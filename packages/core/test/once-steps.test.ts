import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { recentEvents } from "../src/audit";
import { type Context, initialize, openContext } from "../src/context";
import { settings, task } from "../src/db/schema";
import {
  accountLetterTargets,
  accountLetterText,
  CARRIERS,
  listOnceSteps,
  markOnceStep,
  PLATFORMS,
  setAccounts,
} from "../src/once-steps";
import { addPerson } from "../src/people";
import { completeTask } from "../src/tasks";
import { queueSetupReminders } from "../src/web-jobs";
import { tempPaths } from "./helpers";

let paths: ReturnType<typeof tempPaths>;
let ctx: Context;
const NOW = new Date("2026-12-29T12:00:00Z");

beforeEach(async () => {
  paths = tempPaths();
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "dashboard");
});
afterEach(() => paths.cleanup());

const person = (jurisdiction = "AZ") =>
  addPerson(ctx, {
    displayName: "Jane",
    jurisdiction,
    consent: true,
    identifiers: [{ kind: "name", value: "Jane Q Doe" }],
  }).id;
const stepOf = (id: string, step: string) => listOnceSteps(ctx, id).steps.find((s) => s.id === step);

describe("the one-time steps", () => {
  test("the data is whole: every company and link, each id once", () => {
    expect(CARRIERS.length).toBe(13);
    expect(PLATFORMS.length).toBe(60);
    const id = person("CA");
    const all = setAccounts(ctx, id, { carriers: CARRIERS.map((c) => c.id), platforms: PLATFORMS.map((p) => p.id) });
    expect(new Set(all.steps.map((s) => s.id)).size).toBe(all.steps.length);
    for (const s of all.steps) {
      for (const link of [s.link, s.source, ...(s.more ?? []).map((m) => m.link)]) {
        expect(link).toStartWith("https://");
      }
      expect(s.what).not.toMatch(/[–—]/);
    }
    // Every company someone can pick gives them a step, a letter, or both.
    const letters = new Set(accountLetterTargets(ctx, id).map((t) => t.key));
    for (const key of [...CARRIERS.map((c) => `carrier:${c.id}`), ...PLATFORMS.map((p) => `platform:${p.id}`)]) {
      expect(letters.has(key) || all.steps.some((s) => s.id === key || s.id.startsWith(`${key}:`))).toBe(true);
    }
  });

  test("shows a state's own steps only there, and companies only once they're theirs", () => {
    const az = person("AZ");
    const ids = listOnceSteps(ctx, az).steps.map((s) => s.id);
    expect(ids).toContain("do_not_call");
    expect(ids).not.toContain("ca_drop");
    expect(ids).not.toContain("ad:kinesso");
    expect(ids.some((i) => i.startsWith("carrier:") || i.startsWith("platform:"))).toBe(false);
    expect(stepOf(az, "global_privacy_control")?.stateNote).toBeUndefined();
    const ca = person("CA");
    expect(stepOf(ca, "ca_drop")).toBeDefined();
    expect(stepOf(ca, "global_privacy_control")?.stateNote?.note).toContain("California");

    setAccounts(ctx, az, { carriers: ["att"] });
    setAccounts(ctx, az, { platforms: ["spotify"] });
    const after = listOnceSteps(ctx, az);
    expect(after.accounts).toEqual({ carriers: ["att"], platforms: ["spotify"] });
    expect(after.steps.filter((s) => s.group === "carrier").length).toBe(3);
    expect(after.steps.filter((s) => s.group === "platform").map((s) => s.id)).toEqual(["platform:spotify"]);
  });

  test("ticks off, takes back, and never makes a task", () => {
    const id = person();
    markOnceStep(ctx, id, "do_not_call", "done", NOW);
    expect(stepOf(id, "do_not_call")).toMatchObject({ state: "done", markedAt: NOW.toISOString() });
    markOnceStep(ctx, id, "do_not_call", "not_mine", NOW);
    expect(stepOf(id, "do_not_call")?.state).toBe("not_mine");
    markOnceStep(ctx, id, "do_not_call", null, NOW);
    expect(stepOf(id, "do_not_call")).toMatchObject({ state: null, markedAt: null });
    expect(ctx.db.select().from(task).all()).toEqual([]);
    expect(() => markOnceStep(ctx, id, "nope", "done")).toThrow("isn't on this person's list");
    expect(() => markOnceStep(ctx, id, "do_not_call", "later" as never)).toThrow("done or not_mine");
    expect(() => markOnceStep({ ...ctx, actor: "claude-code" }, id, "do_not_call", "done")).toThrow("Only a person");
  });

  test("a step the app also asks about once is answered in both places", () => {
    const asked = person("CA");
    queueSetupReminders(ctx, NOW);
    const [first, second] = ctx.db.select().from(task).all();
    markOnceStep(ctx, asked, "results_about_you", "done", NOW);
    markOnceStep(ctx, asked, "ca_drop", "not_mine", NOW);
    expect(
      ctx.db
        .select()
        .from(task)
        .all()
        .map((t) => t.decision)
        .sort(),
    ).toEqual(["done", "skip"]);
    expect(first && second).toBeTruthy();

    // Answered here first: it's never asked.
    const early = person("AZ");
    markOnceStep(ctx, early, "results_about_you", "done", NOW);
    queueSetupReminders(ctx, NOW);
    expect(
      ctx.db
        .select()
        .from(task)
        .all()
        .filter((t) => t.personId === early),
    ).toEqual([]);

    // Answered on its card: shown as done here.
    const card = person("AZ");
    queueSetupReminders(ctx, NOW);
    const t = ctx.db
      .select()
      .from(task)
      .all()
      .find((x) => x.personId === card)!;
    completeTask(ctx, t.id, { decision: "done" }, NOW);
    expect(stepOf(card, "results_about_you")?.state).toBe("done");
    markOnceStep(ctx, card, "results_about_you", null, NOW);
    expect(stepOf(card, "results_about_you")?.state).toBeNull();
  });

  test("which companies someone uses is sealed and never logged", () => {
    const id = person();
    setAccounts(ctx, id, { carriers: ["verizon"], platforms: ["tinder"] });
    markOnceStep(ctx, id, "platform:tinder", "done");
    const kept = JSON.stringify([ctx.db.select().from(settings).all(), recentEvents(ctx.db)]);
    expect(kept).not.toContain("tinder");
    expect(kept).not.toContain("verizon");
    expect(() => setAccounts(ctx, id, { platforms: ["myspace"] })).toThrow("isn't on the list");
    expect(() => setAccounts({ ...ctx, actor: "claude-code" }, id, {})).toThrow("Only a person");
  });
});

describe("letters to someone's own companies", () => {
  test("go only to the ones they named that publish an address", () => {
    const id = person();
    expect(accountLetterTargets(ctx, id)).toEqual([]);
    // AT&T and Adobe take requests only on their own pages.
    setAccounts(ctx, id, { carriers: ["att", "bell", "cricket-wireless"], platforms: ["adobe", "netflix"] });
    expect(accountLetterTargets(ctx, id)).toEqual([
      {
        key: "carrier:cricket-wireless",
        name: "Cricket Wireless",
        email: "privacypolicy@cricketwireless.com",
        kind: "carrier",
      },
      {
        key: "carrier:bell",
        name: "Bell",
        email: "privacy@bell.ca",
        subject: "Advertising IDs Opt-out",
        kind: "carrier",
      },
      { key: "platform:netflix", name: "Netflix", email: "privacy@netflix.com", kind: "platform" },
    ]);
  });

  test("keep the account, name no law, and say CPNI only to a US phone company", () => {
    const us = accountLetterText("carrier", "Cricket Wireless");
    const ca = accountLetterText("carrier", "Bell");
    const app = accountLetterText("platform", "Netflix");
    expect(us).toContain("CPNI");
    expect(ca).not.toContain("CPNI");
    expect(us).toContain("keep my account and my service");
    expect(app).toContain("Please keep it open");
    for (const text of [us, ca, app]) expect(text).not.toMatch(/\b(law|act|right|rights|CCPA|GDPR|statute)\b/i);
  });
});
