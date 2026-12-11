import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { type Context, initialize, openContext } from "../src/context";
import { type ListingStatus, listing, person, removalRequest, type TaskKind, task } from "../src/db/schema";
import { newId } from "../src/ids";
import { queueHumanSteps } from "../src/jobs";
import { addPerson } from "../src/people";
import { setSetting } from "../src/settings";
import { closeMootTasks } from "../src/task-sweep";
import { listTasks } from "../src/tasks";
import { quietMonitoring, tempPaths } from "./helpers";

const yaml = (slug: string, optOut: string, extra = "") => `
slug: ${slug}
name: ${slug}
domain: ${slug}.com
category: people_search
tier: 1
${extra}
search:
  url: https://${slug}.com/name/{name_slug}
  by: [name]
opt_out:
${optOut}
recheck_days: 30
turnaround_days: 3
sources:
  - title: test
    url: https://example.org
`;
const FORM = (slug: string) => `  method: form\n  url: https://${slug}.com/optout\n  needs: [listing_url]`;

let paths: ReturnType<typeof tempPaths>;
let catalogDir: string;
let ctx: Context;
let personId: string;
const day = (n: number) => new Date(Date.UTC(2026, 11, 6 + n, 12));

beforeEach(async () => {
  paths = tempPaths();
  catalogDir = mkdtempSync(join(tmpdir(), "pd-brokers-"));
  process.env.PD_BROKERS_DIR = catalogDir;
  for (const f of readdirSync(catalogDir)) rmSync(join(catalogDir, f));
  for (const [slug, text] of Object.entries({
    formco: yaml("formco", FORM("formco")),
    parentco: yaml("parentco", FORM("parentco")),
    childco: yaml("childco", "  method: parent", "parent: parentco"),
  })) {
    writeFileSync(join(catalogDir, `${slug}.yaml`), text);
  }
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "pd-scheduler");
  personId = addPerson(ctx, {
    displayName: "Jane",
    jurisdiction: "AZ",
    consent: true,
    identifiers: [{ kind: "name", value: "Jane Q Doe" }],
  }).id;
  quietMonitoring(ctx, personId);
  // Syncs the catalog in.
  queueHumanSteps(ctx, day(0));
});

afterEach(() => {
  paths.cleanup();
  rmSync(catalogDir, { recursive: true, force: true });
  delete process.env.PD_BROKERS_DIR;
});

function addListing(status: ListingStatus, brokerSlug = "formco") {
  const id = newId("lst");
  ctx.db
    .insert(listing)
    .values({
      id,
      personId,
      brokerSlug,
      urlSealed: ctx.vault.seal(`https://${brokerSlug}.com/p/${id}`, "listing.url"),
      urlHash: id,
      matchedIdentifiers: ["name"],
      matchConfidence: 90,
      firstSeen: day(0).toISOString(),
      lastSeen: day(0).toISOString(),
      status,
    })
    .run();
  return id;
}

function addRequest(result: string, at: Date, opts: { brokerSlug?: string; listingId?: string | null } = {}) {
  const id = newId("opt");
  ctx.db
    .insert(removalRequest)
    .values({
      id,
      personId,
      brokerSlug: opts.brokerSlug ?? "formco",
      listingId: opts.listingId ?? null,
      method: "form",
      agent: "test",
      issuedAt: at.toISOString(),
      finishedAt: at.toISOString(),
      result: result as "submitted",
      ...(result === "submitted" ? { submittedAt: at.toISOString() } : {}),
    })
    .run();
  return id;
}

function addTask(
  kind: TaskKind,
  opts: { brokerSlug?: string | null; listingId?: string | null; requestId?: string; at?: Date; notes?: string } = {},
) {
  const id = newId("tsk");
  ctx.db
    .insert(task)
    .values({
      id,
      kind,
      personId: kind === "notice" ? null : personId,
      brokerSlug: opts.brokerSlug === undefined ? "formco" : opts.brokerSlug,
      listingId: opts.listingId ?? null,
      requestId: opts.requestId ?? null,
      createdAt: (opts.at ?? day(0)).toISOString(),
      notes: opts.notes ?? null,
    })
    .run();
  return id;
}

const taskRow = (id: string) => ctx.db.select().from(task).where(eq(task.id, id)).get()!;
const openIds = () => listTasks(ctx).map((t) => t.id);

describe("tasks that stopped mattering close themselves", () => {
  test("a step whose listing was already sent, removed or dismissed closes, with why; ones still needed stay", () => {
    const sent = addTask("captcha", { listingId: addListing("submitted") });
    const gone = addTask("manual", { listingId: addListing("removed") });
    const notMe = addTask("review_match", { listingId: addListing("dismissed") });
    const stuck = addTask("captcha", { listingId: addListing("needs_human") });
    const review = addTask("review_match", { listingId: addListing("needs_human") });
    // Sent, but waiting on a confirmation link the person may be asked to click.
    const click = addTask("manual", { listingId: addListing("awaiting_confirmation") });

    const { closed } = closeMootTasks(ctx, day(1));
    expect(closed.map((c) => c.id).sort()).toEqual([sent, gone, notMe].sort());
    expect(taskRow(sent)).toMatchObject({
      decision: "moot",
      closedWhy: "The opt-out for this listing was already sent.",
      doneAt: day(1).toISOString(),
    });
    expect(taskRow(gone).closedWhy).toBe("This listing is already gone from the site.");
    expect(openIds().sort()).toEqual([stuck, review, click].sort());
  });

  test("a step closes when a newer opt-out for the same site went through without it", () => {
    const old = addRequest("needs_human", day(0));
    const step = addTask("phone", { requestId: old });
    expect(closeMootTasks(ctx, day(1)).closed).toHaveLength(0);
    addRequest("submitted", day(2));
    expect(closeMootTasks(ctx, day(2)).closed.map((c) => c.id)).toEqual([step]);
    expect(taskRow(step).closedWhy).toContain("was sent without this step");
  });

  test("a step closes once its own opt-out was settled another way, like a link the app clicked", () => {
    const req = addRequest("awaiting_confirmation", day(0));
    const click = addTask("manual", { requestId: req });
    expect(closeMootTasks(ctx, day(1)).closed).toHaveLength(0);
    ctx.db.update(removalRequest).set({ result: "submitted" }).where(eq(removalRequest.id, req)).run();
    expect(closeMootTasks(ctx, day(2)).closed.map((c) => c.id)).toEqual([click]);
    expect(taskRow(click).closedWhy).toBe("This opt-out was already sent.");
  });

  test("of two open tasks asking the same thing, only the newest stays", () => {
    const l = addListing("needs_human");
    const older = addTask("captcha", { listingId: l, at: day(0) });
    const newer = addTask("captcha", { listingId: l, at: day(1) });
    const otherKind = addTask("manual", { listingId: l, at: day(0) });
    expect(closeMootTasks(ctx, day(2)).closed.map((c) => c.id)).toEqual([older]);
    expect(openIds().sort()).toEqual([newer, otherKind].sort());
  });

  test("a hand search of a brand closes once its parent's opt-out went through, but not after recheck_days", () => {
    const search = addTask("search", { brokerSlug: "childco" });
    addRequest("awaiting_confirmation", day(0), { brokerSlug: "parentco" });
    expect(closeMootTasks(ctx, day(1)).closed).toHaveLength(0);

    addRequest("submitted", day(1), { brokerSlug: "parentco" });
    expect(closeMootTasks(ctx, day(40)).closed).toHaveLength(0); // too long ago to count
    expect(closeMootTasks(ctx, day(2)).closed.map((c) => c.id)).toEqual([search]);
    expect(taskRow(search).closedWhy).toBe(
      "parentco's opt-out went through and covers childco, so searching it by hand isn't needed.",
    );
  });

  test("asking to send an ID closes once the household sends it without asking and one is on file", () => {
    const ask = addTask("approve");
    setSetting(ctx.db, "optout.send_id_without_asking", true, personId);
    expect(closeMootTasks(ctx, day(1)).closed).toHaveLength(0); // no ID yet: the task says to add one
    ctx.db.update(person).set({ idDocumentPath: "ids/jane.enc" }).where(eq(person.id, personId)).run();
    expect(closeMootTasks(ctx, day(1)).closed.map((c) => c.id)).toEqual([ask]);
  });

  test("an old notice about sites missing from the catalog closes once they're all in it", () => {
    const notes = (sites: string) =>
      `2 data brokers aren't in the catalog yet: ${sites}. Agents only work on catalog sites.`;
    const added = addTask("notice", { brokerSlug: null, notes: notes("FormCo (formco.com), ParentCo (parentco.com)") });
    const missing = addTask("notice", {
      brokerSlug: null,
      notes: notes("FormCo (formco.com), Elsewhere (elsewhere.com)"),
    });
    expect(closeMootTasks(ctx, day(1)).closed.map((c) => c.id)).toEqual([added]);
    expect(openIds()).toEqual([missing]);
  });

  test("every run sweeps before it queues work", () => {
    const step = addTask("captcha", { listingId: addListing("submitted") });
    queueHumanSteps(ctx, day(1));
    expect(taskRow(step).decision).toBe("moot");
  });
});
