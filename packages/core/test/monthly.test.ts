import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAutopilot } from "../src/autopilot-switch";
import { syncCatalogIfChanged } from "../src/catalog/sync";
import { type Context, initialize, openContext } from "../src/context";
import { saveCredential } from "../src/credentials";
import { type ListingStatus, listing, message, removalRequest, scan } from "../src/db/schema";
import { type DiscordApi, setDiscordSetup, syncDiscord } from "../src/discord";
import type { OutgoingMail } from "../src/email-optouts";
import { PdError } from "../src/errors";
import { newId } from "../src/ids";
import { listMessages } from "../src/messaging";
import {
  monthlyEmail,
  monthlyPreview,
  monthlyStatus,
  retryMonthlyMessage,
  sendMonthlyMessage,
  setMonthlyChoice,
  testMonthlyMessage,
} from "../src/monthly";
import { type MonthlyResults, monthlyMessage, monthlyResults, shiftMonth, wallClock } from "../src/monthly-results";
import { addPerson, setMailbox, setOptOutEmail } from "../src/people";
import { type SmsApi, setSmsSetup, syncSms } from "../src/sms";
import { tempPaths } from "./helpers";

const site = (slug: string, name: string) => `
slug: ${slug}
name: ${name}
domain: ${slug}.com
category: people_search
tier: 1
search:
  url: https://${slug}.com/name/{name_slug}
  by: [name]
opt_out:
  method: form
  url: https://${slug}.com/optout
  needs: [listing_url]
recheck_days: 30
turnaround_days: 3
sources:
  - title: test
    url: https://example.org
`;

const PHOENIX = "America/Phoenix";
/** 10 in the morning in Phoenix. */
const at = (day: string) => new Date(`${day}T17:00:00Z`);

let paths: ReturnType<typeof tempPaths>;
let catalogDir: string;
let ctx: Context;

beforeEach(async () => {
  paths = tempPaths();
  catalogDir = mkdtempSync(join(tmpdir(), "pd-brokers-"));
  writeFileSync(join(catalogDir, "findco.yaml"), site("findco", "FindCo"));
  writeFileSync(join(catalogDir, "peopleco.yaml"), site("peopleco", "PeopleCo"));
  process.env.PD_BROKERS_DIR = catalogDir;
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "dashboard");
  syncCatalogIfChanged(ctx);
});

afterEach(() => {
  paths.cleanup();
  rmSync(catalogDir, { recursive: true, force: true });
  delete process.env.PD_BROKERS_DIR;
});

function person(displayName = "Jane", inbox = true) {
  const { id } = addPerson(ctx, {
    displayName,
    jurisdiction: "AZ",
    consent: true,
    identifiers: [{ kind: "name", value: `${displayName} Example` }],
  });
  if (inbox) {
    const address = `${displayName.toLowerCase()}.optout@example.com`;
    setOptOutEmail(ctx, id, address);
    setMailbox(ctx, id, {
      host: "imap.example.com",
      port: 993,
      user: address,
      password: "pw",
      secure: true,
      send: { host: "smtp.example.com", port: 465, secure: true },
    });
  }
  return id;
}

function addListing(personId: string, over: Partial<typeof listing.$inferInsert> & { status: ListingStatus }) {
  const id = newId("lst");
  ctx.db
    .insert(listing)
    .values({
      id,
      personId,
      brokerSlug: "findco",
      urlSealed: ctx.vault.seal(`https://findco.com/${id}`, "listing.url"),
      urlHash: id,
      ...over,
    })
    .run();
  return id;
}

function addRequest(personId: string, listingId: string, over: Partial<typeof removalRequest.$inferInsert>) {
  ctx.db
    .insert(removalRequest)
    .values({
      id: newId("opt"),
      personId,
      brokerSlug: "findco",
      listingId,
      method: "form",
      agent: "test",
      result: "submitted",
      ...over,
    })
    .run();
}

function addSearch(personId: string, finishedAt: string, result: "found" | "not_found" | "blocked" = "not_found") {
  ctx.db
    .insert(scan)
    .values({ id: newId("scn"), personId, brokerSlug: "findco", agent: "test", finishedAt, result })
    .run();
}

const byEmail = { channel: "email", email: "jane@example.com", timeZone: PHOENIX } as const;
/** A mail sender that keeps what it's given, or fails with an error. */
function mailbox(fail?: () => unknown) {
  const sent: OutgoingMail[] = [];
  return {
    sent,
    mail: async (_box: unknown, mail: OutgoingMail) => {
      const error = fail?.();
      if (error) throw error;
      sent.push(mail);
    },
  };
}

describe("a month", () => {
  test("is counted in the household's own time zone", () => {
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    // 5 in the afternoon on December 31 in Phoenix is already January in UTC.
    expect(wallClock(PHOENIX)("2027-01-01T00:30:00Z")).toEqual({ month: "2026-12", day: 31, hour: 17 });
    expect(wallClock("UTC")("2027-01-01T00:30:00Z")).toEqual({ month: "2027-01", day: 1, hour: 0 });
  });

  test("counts what was removed, what came back and what was searched, in that month only", () => {
    const jane = person();
    const sam = person("Sam", false);
    const gone = addListing(jane, { status: "removed", statusChangedAt: "2026-12-10T12:00:00Z" });
    addRequest(jane, gone, { outcome: "removed", outcomeAt: "2026-12-10T12:00:00Z" });
    const earlier = addListing(jane, { status: "removed", statusChangedAt: "2026-11-10T12:00:00Z" });
    addRequest(jane, earlier, { outcome: "removed", outcomeAt: "2026-11-10T12:00:00Z" });
    // A page the person said was gone themselves: no request says so.
    addListing(sam, { status: "removed", statusChangedAt: "2026-12-31T23:00:00-07:00", brokerSlug: "peopleco" });
    // Removed in December, back before it ended, and filed again.
    const back = addListing(jane, { status: "submitted", reappearedAt: "2026-12-20T12:00:00Z" });
    addRequest(jane, back, {
      outcome: "removed",
      outcomeAt: "2026-12-02T12:00:00Z",
      submittedAt: "2026-11-20T12:00:00Z",
    });
    addRequest(jane, back, { submittedAt: "2026-12-21T12:00:00Z" });
    addListing(jane, { status: "reappeared", reappearedAt: "2026-12-28T12:00:00Z" });
    addSearch(jane, "2026-12-05T12:00:00Z");
    addSearch(sam, "2026-12-06T12:00:00Z", "found");
    addSearch(jane, "2026-12-07T12:00:00Z", "blocked");
    addSearch(jane, "2027-01-01T12:00:00Z");

    expect(monthlyResults(ctx, "2026-12", PHOENIX)).toMatchObject({
      removed: [
        { person: "Jane", count: 2, sites: { names: ["FindCo"], more: false } },
        { person: "Sam", count: 1, sites: { names: ["PeopleCo"], more: false } },
      ],
      cameBack: { count: 2, refiled: 1, queued: 1 },
      searches: { done: 2, sites: 1, stopped: 1 },
    });
  });
});

describe("the words", () => {
  const results = (over: Partial<MonthlyResults> = {}): MonthlyResults => ({
    month: "2026-12",
    removed: [
      { person: "Jane", count: 9, sites: { names: ["FindCo", "PeopleCo", "LookupCo"], more: true } },
      { person: "Sam", count: 1, sites: { names: ["FindCo"], more: false } },
    ],
    cameBack: { count: 2, refiled: 2, queued: 0, sites: { names: ["FindCo", "PeopleCo"], more: false } },
    companiesDone: 6,
    searches: { done: 212, sites: 87, stopped: 4 },
    agentReady: true,
    ...over,
  });

  test("an email says who, where, and that it's still running", () => {
    expect(monthlyMessage(results(), "email")).toEqual({
      subject: "Broker Break in December: 10 listings removed, 2 came back",
      text: [
        "10 listings were removed:\n- Jane: 9, on FindCo, PeopleCo, LookupCo and others\n- Sam: 1, on FindCo",
        "2 listings came back, on FindCo and PeopleCo. New removal requests went out for both.",
        "6 companies answered that they deleted someone's details or stopped selling them.",
        "Broker Break is still running. It finished 212 searches on 87 sites in December. There's nothing for you to do.",
      ].join("\n\n"),
    });
  });

  test("a text is short and names nobody", () => {
    const { text } = monthlyMessage(results(), "sms");
    expect(text).toBe(
      "Broker Break in December: 10 listings removed, 2 came back. New removal requests went out for both. 6 companies deleted your details. Broker Break is still running. It finished 212 searches on 87 sites in December.",
    );
  });

  test("a month with nothing in it says so, and that it's still running", () => {
    const quiet = results({
      removed: [],
      cameBack: { count: 0, refiled: 0, queued: 0, sites: { names: [], more: false } },
      companiesDone: 0,
    });
    const { subject, text } = monthlyMessage(quiet, "email");
    expect(subject).toBe("Broker Break in December: nothing removed, nothing came back");
    expect(text).toContain("Nothing was removed.\n\nNothing came back.\n\nBroker Break is still running.");
  });

  test("never says all is well when no search got through", () => {
    const stuck = results({ searches: { done: 0, sites: 0, stopped: 0 }, agentReady: false });
    const { text } = monthlyMessage(stuck, "discord");
    expect(text).toContain("no search finished in December. Searches are on hold now");
    const stopped = results({ searches: { done: 0, sites: 0, stopped: 3 } });
    expect(monthlyMessage(stopped, "discord").text).toContain("3 searches were stopped by the sites or an error.");
    // It searched that month, and then its sign-in ran out.
    const since = monthlyMessage(results({ agentReady: false }), "email").text;
    expect(since).toContain("finished 212 searches on 87 sites in December. Searches are on hold now");
    for (const t of [text, since]) {
      expect(t).not.toContain("nothing for you to do");
      expect(t).not.toContain("still running");
    }
  });

  test("a big household stays inside Discord's limit", () => {
    const DISCORD_LIMIT = 2000;
    const crowd = Array.from({ length: 60 }, (_, i) => ({
      person: `Person With A Long Name ${i}`,
      count: 1,
      sites: { names: ["A Company With A Long Name", "Another With A Long Name", "A Third Long Name"], more: true },
    }));
    const { text } = monthlyMessage(results({ removed: crowd }), "discord");
    expect(text).toContain("- 52 other people: 52");
    expect(text.length).toBeLessThan(DISCORD_LIMIT);
  });
});

describe("sending", () => {
  test("nothing goes out until someone picks a place, and only a person can", async () => {
    person();
    const box = mailbox();
    expect(await sendMonthlyMessage(ctx, at("2027-01-01"), box)).toBeNull();
    expect(monthlyStatus(ctx)).toMatchObject({ channel: null, next: null, problem: null });
    expect(() => setMonthlyChoice({ ...ctx, actor: "claude-code" }, byEmail)).toThrow("Only a person");
    expect(() => setMonthlyChoice(ctx, { channel: "email", timeZone: PHOENIX })).toThrow("email address");
    expect(() => setMonthlyChoice(ctx, { channel: "discord", timeZone: PHOENIX })).toThrow("Discord isn't set up");
    expect(() => setMonthlyChoice(ctx, { ...byEmail, email: "nope" })).toThrow();
    expect(box.sent).toEqual([]);
  });

  test("goes once, on the 1st from 9 in the morning, about the month before", async () => {
    person();
    const box = mailbox();
    setMonthlyChoice(ctx, byEmail, at("2026-12-29"));
    expect(monthlyStatus(ctx, at("2026-12-29")).next).toEqual({ month: "2026-12", on: "2027-01-01", due: false });
    expect(monthlyStatus(ctx, at("2027-01-01")).next).toMatchObject({ month: "2026-12", due: true });
    expect(monthlyEmail(ctx)).toEqual({ email: "jane@example.com" });

    expect(await sendMonthlyMessage(ctx, at("2026-12-31"), box)).toBeNull();
    // 8 in the morning in Phoenix.
    expect(await sendMonthlyMessage(ctx, new Date("2027-01-01T15:00:00Z"), box)).toBeNull();
    expect(await sendMonthlyMessage(ctx, at("2027-01-01"), box)).toEqual({
      month: "2026-12",
      sent: true,
      problem: null,
    });
    expect(await sendMonthlyMessage(ctx, at("2027-01-02"), box)).toBeNull();
    expect(box.sent).toHaveLength(1);
    expect(box.sent[0]).toMatchObject({ from: "jane.optout@example.com", to: "jane@example.com" });
    expect(listMessages(ctx)).toMatchObject([
      { month: "2026-12", channel: "email", sent: true, problem: null, taskId: null, body: box.sent[0]!.text },
    ]);
    expect(monthlyStatus(ctx, at("2027-01-02")).next).toEqual({ month: "2027-01", on: "2027-02-01", due: false });
  });

  test("a computer that was off sends the latest month when it's back, not every one it missed", async () => {
    person();
    const box = mailbox();
    setMonthlyChoice(ctx, byEmail, at("2026-10-15"));
    expect(await sendMonthlyMessage(ctx, at("2027-01-05"), box)).toMatchObject({ month: "2026-12", sent: true });
    expect(await sendMonthlyMessage(ctx, at("2027-01-06"), box)).toBeNull();
  });

  test("nothing goes out while it's switched off", async () => {
    person();
    const box = mailbox();
    setMonthlyChoice(ctx, byEmail, at("2026-12-15"));
    setAutopilot(ctx, false);
    expect(await sendMonthlyMessage(ctx, at("2027-01-01"), box)).toBeNull();
    expect(monthlyStatus(ctx, at("2027-01-01")).paused).toBe("switched_off");
  });

  test("one that fails keeps its reason, is tried again a few hours later, and goes once", async () => {
    person();
    let down = true;
    const box = mailbox(() => down && Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    setMonthlyChoice(ctx, byEmail, at("2026-12-15"));
    expect(await sendMonthlyMessage(ctx, at("2027-01-01"), box)).toMatchObject({ sent: false });
    const status = monthlyStatus(ctx, at("2027-01-01"));
    expect(status).toMatchObject({ failedMonth: "2026-12", next: { month: "2026-12" } });
    expect(status.problem).toContain("didn't answer");
    expect(listMessages(ctx)).toMatchObject([{ month: "2026-12", sent: false, problem: status.problem }]);

    down = false;
    expect(await sendMonthlyMessage(ctx, new Date("2027-01-01T18:00:00Z"), box)).toBeNull();
    expect(await sendMonthlyMessage(ctx, new Date("2027-01-01T20:00:00Z"), box)).toMatchObject({ sent: true });
    expect(box.sent).toHaveLength(1);
    expect(ctx.db.select().from(message).all()).toHaveLength(1);
    expect(monthlyStatus(ctx, at("2027-01-02"))).toMatchObject({ failedMonth: null, problem: null });
  });

  test("while it's going out it's neither sent nor failed, and only one goes", async () => {
    person();
    setMonthlyChoice(ctx, byEmail, at("2026-12-15"));
    const now = at("2027-01-01");
    let during: unknown;
    const mail = async () => {
      expect(await retryMonthlyMessage(ctx, now, { mail })).toMatchObject({ sending: "2026-12" });
      during = { status: monthlyStatus(ctx, now), messages: listMessages(ctx) };
    };
    expect(await sendMonthlyMessage(ctx, now, { mail })).toMatchObject({ sent: true });
    expect(during).toMatchObject({
      status: { sending: "2026-12", failedMonth: null, problem: null, lastSent: null },
      messages: [{ month: "2026-12", sending: true, sent: false, problem: null }],
    });
    expect(monthlyStatus(ctx, now)).toMatchObject({ sending: null, lastSent: { month: "2026-12", problem: null } });
    expect(listMessages(ctx)).toMatchObject([{ sending: false, sent: true }]);
  });

  test("one that never went isn't called sent after turning it off and on", async () => {
    person();
    setMonthlyChoice(ctx, byEmail, at("2026-12-15"));
    const now = at("2027-01-01");
    await sendMonthlyMessage(
      ctx,
      now,
      mailbox(() => new Error("no")),
    );
    setMonthlyChoice(ctx, { channel: null, timeZone: PHOENIX }, now);
    setMonthlyChoice(ctx, byEmail, now);
    expect(monthlyStatus(ctx, now)).toMatchObject({ failedMonth: null, problem: null, lastSent: null });
  });

  test("a person can try a failed one again at once", async () => {
    person();
    setMonthlyChoice(ctx, byEmail, at("2026-12-15"));
    await sendMonthlyMessage(
      ctx,
      at("2027-01-01"),
      mailbox(() => new Error("no")),
    );
    const box = mailbox();
    expect(await retryMonthlyMessage(ctx, at("2027-01-01"), box)).toMatchObject({ failedMonth: null, problem: null });
    await retryMonthlyMessage(ctx, at("2027-01-01"), box);
    expect(box.sent).toHaveLength(1);
  });

  test("another opt-out inbox sends it when the first one can't", async () => {
    person();
    person("Sam");
    const box = mailbox();
    let calls = 0;
    const mail: typeof box.mail = async (from, m) => {
      if (calls++ === 0) throw new Error("no");
      await box.mail(from, m);
    };
    setMonthlyChoice(ctx, byEmail, at("2026-12-15"));
    expect(await sendMonthlyMessage(ctx, at("2027-01-01"), { mail })).toMatchObject({ sent: true });
    expect(box.sent).toHaveLength(1);
  });

  test("on Discord: the reason for a refusal is said in plain words, and a reply to one that went is left alone", async () => {
    person("Jane", false);
    saveCredential(ctx, "discord_token", `${"a".repeat(26)}.${"b".repeat(6)}.${"c".repeat(38)}`);
    setDiscordSetup(ctx, { channelId: "123456789012345678", allowedUserIds: ["998877665544332211"] });
    setMonthlyChoice(ctx, { channel: "discord", timeZone: PHOENIX }, at("2026-12-15"));
    const posts: string[] = [];
    let status = 403;
    const discord: DiscordApi = {
      send: async (_channel, content) => {
        if (status) throw new PdError("discord_error", "no", { status });
        posts.push(content);
        return { id: "42" };
      },
      messagesAfter: async () => [
        { id: "43", content: "yes", author: { id: "998877665544332211" }, message_reference: { message_id: "42" } },
      ],
      react: async () => {},
    };
    await sendMonthlyMessage(ctx, at("2027-01-01"), { discord });
    expect(monthlyStatus(ctx, at("2027-01-01")).problem).toContain("isn't allowed to post");
    status = 0;
    await sendMonthlyMessage(ctx, at("2027-01-02"), { discord });
    expect(posts[0]).toStartWith("**Broker Break in December 2026**");
    expect(await syncDiscord({ ...ctx, actor: "discord" }, discord)).toMatchObject({ answered: 0, failed: 0 });
  });

  test("by text: one number that fails is named without texting the others again, and bodies leave Twilio's logs", async () => {
    person("Jane", false);
    saveCredential(ctx, "twilio", `AC${"0".repeat(32)}:${"f".repeat(32)}`);
    setSmsSetup(ctx, { from: "+16025550100", to: ["+16025550101", "+16025550102"] });
    setMonthlyChoice(ctx, { channel: "sms", timeZone: PHOENIX }, at("2026-12-15"));
    const redacted: string[] = [];
    let texts = 0;
    const sms: SmsApi = {
      send: async (_from, to) => {
        if (to.endsWith("02")) throw new PdError("sms_error", "no", { status: 400 });
        return { sid: `SM${++texts}` };
      },
      received: async () => [],
      redact: async (sid) => void redacted.push(sid),
    };
    expect(await sendMonthlyMessage(ctx, at("2027-01-01"), { sms })).toMatchObject({ sent: true });
    expect(listMessages(ctx)[0]!.problem).toContain("It reached 1 of 2 numbers.");
    expect(await sendMonthlyMessage(ctx, at("2027-01-02"), { sms })).toBeNull();
    expect(texts).toBe(1);
    await syncSms({ ...ctx, actor: "sms" }, sms, at("2027-01-02"));
    expect(redacted).toEqual(["SM1"]);
  });

  test("a test goes to the saved place and isn't kept as a month", async () => {
    person();
    await expect(testMonthlyMessage(ctx)).rejects.toThrow("Pick where");
    setMonthlyChoice(ctx, byEmail);
    const box = mailbox();
    expect(await testMonthlyMessage(ctx, new Date(), box)).toEqual({ ok: true });
    expect(box.sent[0]!.subject).toBe("A test from Broker Break");
    await expect(
      testMonthlyMessage(
        ctx,
        new Date(),
        mailbox(() => new Error("no")),
      ),
    ).rejects.toThrow();
    expect(listMessages(ctx)).toEqual([]);
  });

  test("turning it off stops it, and switching channels keeps the month and the address", async () => {
    person();
    setMonthlyChoice(ctx, byEmail, at("2026-12-15"));
    setMonthlyChoice(ctx, { channel: "email", timeZone: PHOENIX }, at("2027-01-10"));
    expect(monthlyStatus(ctx, at("2027-01-10")).next!.month).toBe("2026-12");
    setMonthlyChoice(ctx, { channel: null, timeZone: PHOENIX });
    expect(await sendMonthlyMessage(ctx, at("2027-01-10"), mailbox())).toBeNull();
  });

  test("a preview reads this month so far", () => {
    const jane = person();
    addSearch(jane, "2026-12-05T12:00:00Z");
    const { subject } = monthlyPreview(ctx, "email", PHOENIX, at("2026-12-20"));
    expect(subject).toStartWith("Broker Break in December");
  });
});
