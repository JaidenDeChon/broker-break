import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { parse } from "yaml";
import { brokerSchema, coversJurisdiction } from "../src/catalog/schema";
import { type Context, initialize, openContext } from "../src/context";
import { listing, removalRequest, task } from "../src/db/schema";
import {
  countDue,
  MAX_OPT_OUT_ATTEMPTS,
  nextJob,
  type OptOutJob,
  queueHumanSteps,
  reportJob,
  type reportOptOut,
  type reportScan,
  type ScanJob,
} from "../src/jobs";
import { addListing, listListings } from "../src/listings";
import { addPerson, removePerson, setIdDocument, setMailbox, setOptOutEmail } from "../src/people";
import { setUserSetting } from "../src/settings-keys";
import { completeTask, listTasks } from "../src/tasks";
import { quietMonitoring, tempPaths } from "./helpers";

const yaml = (slug: string, optOut: string, extra = "", search = true) => `
slug: ${slug}
name: ${slug}
domain: ${slug}.com
category: people_search
tier: 1
${extra}
${search ? `search:\n  url: https://${slug}.com/name/{name_slug}\n  by: [name]` : ""}
opt_out:
${optOut}
recheck_days: 30
turnaround_days: 3
sources:
  - title: test
    url: https://example.org
`;
const FORM = (slug: string) =>
  `  method: form\n  url: https://${slug}.com/optout\n  needs: [listing_url, optout_email]`;

let paths: ReturnType<typeof tempPaths>;
let catalogDir: string;
let ctx: Context;
/** The same install, as a person at the CLI: only people finish tasks. */
const asPerson = (): Context => ({ ...ctx, actor: "cli" });
const day = (n: number) => new Date(Date.UTC(2026, 11, 6 + n, 12));

function catalog(files: Record<string, string>) {
  for (const f of readdirSync(catalogDir)) rmSync(join(catalogDir, f));
  for (const [slug, text] of Object.entries(files)) writeFileSync(join(catalogDir, `${slug}.yaml`), text);
}

beforeEach(async () => {
  paths = tempPaths();
  catalogDir = mkdtempSync(join(tmpdir(), "pd-brokers-"));
  process.env.PD_BROKERS_DIR = catalogDir;
  catalog({ formco: yaml("formco", FORM("formco")) });
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "claude-code");
});

afterEach(() => {
  paths.cleanup();
  rmSync(catalogDir, { recursive: true, force: true });
  delete process.env.PD_BROKERS_DIR;
});

const jane = (optOutEmail = true, jurisdiction = "AZ") => {
  const p = addPerson(ctx, {
    displayName: "Jane",
    jurisdiction,
    consent: true,
    identifiers: [
      { kind: "name", value: "Jane Q Doe" },
      { kind: "city", value: "Tempe, AZ" },
      { kind: "dob", value: "1990-06-15" },
      { kind: "phone", value: "6025550100" },
    ],
  });
  if (optOutEmail) setOptOutEmail(ctx, p.id, "jane.optout@example.com");
  quietMonitoring(ctx, p.id);
  return p;
};

const scanOf = (when: Date) => nextJob(ctx, { kind: "scan" }, when).job as ScanJob;
const optOutOf = (when: Date, opts = {}) => nextJob(ctx, { kind: "optout", ...opts }, when).job as OptOutJob | null;
const reportScanJob = (id: string, r: Parameters<typeof reportScan>[2], when: Date) =>
  reportJob(ctx, id, r, when) as ReturnType<typeof reportScan>;
const reportOptOutJob = (id: string, r: Parameters<typeof reportOptOut>[2], when: Date) =>
  reportJob(ctx, id, r, when) as ReturnType<typeof reportOptOut>;

/** Scans formco and reports one confident listing. */
function findListing(slug = "formco", when = day(0)) {
  const s = nextJob(ctx, { kind: "scan" }, when).job as ScanJob;
  expect(s.broker.slug).toBe(slug);
  const url = `https://${slug}.com/p/jane-q-doe-1`;
  const r = reportScanJob(
    s.id,
    { result: "found", listings: [{ url, matched: ["name", "age"], confidence: 90 }] },
    when,
  );
  return { listingId: r.listings[0]!.id, url };
}

const statusOf = (id: string) => ctx.db.select().from(listing).where(eq(listing.id, id)).get()!.status;

describe("opt-out jobs", () => {
  test("a found listing gets an opt-out with only the fields its form needs", () => {
    const p = jane();
    const { listingId, url } = findListing();
    const job = optOutOf(day(0))!;
    expect(job.kind).toBe("optout");
    expect(job.listingId).toBe(listingId);
    expect(job.fields).toEqual({ listing_url: url, optout_email: "jane.optout@example.com" });
    expect(JSON.stringify(job)).not.toContain("6025550100");
    expect(job.playbook).toBe("agents/skills/opt-out.md");
    expect(job.legal).toBeUndefined(); // Arizona has no privacy law to cite
    expect(optOutOf(day(0))).toBeNull(); // leased

    const r = reportOptOutJob(job.id, { result: "submitted", confirmationRef: "A-123" }, day(0));
    expect(r.result).toBe("submitted");
    expect(statusOf(listingId)).toBe("submitted");
    const req = ctx.db.select().from(removalRequest).where(eq(removalRequest.id, job.id)).get()!;
    expect(req.personId).toBe(p.id);
    expect(req.dueBy).toBe(day(3).toISOString());
    expect(req.confirmationRef).toBe("A-123");
  });

  test("without an opt-out email the job waits and says why", () => {
    jane(false);
    findListing();
    const r = nextJob(ctx, { kind: "optout" }, day(0));
    expect(r.job).toBeNull();
    expect(r.skipped?.some((s) => s.reason.includes("opt-out email"))).toBe(true);
  });

  test("bad reports are rejected", () => {
    jane();
    findListing();
    const job = optOutOf(day(0))!;
    expect(() => reportOptOutJob(job.id, { result: "submitted", confirmationRef: "Jane Doe 602" }, day(0))).toThrow(
      "short code",
    );
    expect(() => reportOptOutJob(job.id, { result: "needs_human" }, day(0))).toThrow("needs a step");
    expect(() => reportOptOutJob(job.id, { result: "found" as never }, day(0))).toThrow("result must be");
  });

  test("an expired opt-out lease is handed out again and the old one can't report", () => {
    jane();
    findListing();
    const a = optOutOf(day(0))!;
    const b = optOutOf(new Date(day(0).getTime() + 3 * 3_600_000))!;
    expect(b.id).not.toBe(a.id);
    expect(() => reportOptOutJob(a.id, { result: "submitted" }, day(0))).toThrow("expired");
  });

  test("needs_human becomes a task; done counts as sent, skip marks it failed", () => {
    jane();
    const { listingId } = findListing();
    const job = optOutOf(day(0))!;
    const r = reportOptOutJob(job.id, { result: "needs_human", step: "phone" }, day(0));
    expect(statusOf(listingId)).toBe("needs_human");
    const t = listTasks(ctx).find((x) => x.id === r.tasks[0])!;
    expect(t.kind).toBe("phone");
    expect(t.requestId).toBe(job.id);
    expect(optOutOf(day(1))).toBeNull(); // waiting on the person
    completeTask(asPerson(), t.id, {}, day(1));
    expect(statusOf(listingId)).toBe("submitted");
    const req = ctx.db.select().from(removalRequest).where(eq(removalRequest.id, job.id)).get()!;
    expect(req.result).toBe("submitted");
    expect(req.dueBy).toBe(day(4).toISOString());
  });

  test("blocked becomes a captcha task; refused marks the listing failed", () => {
    jane();
    const { listingId } = findListing();
    const a = optOutOf(day(0))!;
    const r = reportOptOutJob(a.id, { result: "blocked" }, day(0));
    const t = listTasks(asPerson(), { guide: true }).find((x) => x.id === r.tasks[0])!;
    expect(t.kind).toBe("captcha");
    // The person gets the form to finish and the listing it's for.
    expect(t.guide!.links.map((l) => l.url)).toEqual([
      "https://formco.com/optout",
      "https://formco.com/p/jane-q-doe-1",
    ]);
    expect(t.guide!.steps.at(-1)).toMatch(/Done.*Skip/);
    completeTask(asPerson(), t.id, { decision: "skip" }, day(0));
    expect(statusOf(listingId)).toBe("failed");
  });

  test("error is retried after a day", () => {
    jane();
    findListing();
    const a = optOutOf(day(0))!;
    reportOptOutJob(a.id, { result: "error" }, day(0));
    expect(optOutOf(new Date(day(0).getTime() + 3_600_000))).toBeNull();
    expect(optOutOf(day(1))?.listingId).toBe(a.listingId!);
  });
});

describe("rechecks", () => {
  function submitted() {
    jane();
    const found = findListing();
    const job = optOutOf(day(0))!;
    reportOptOutJob(job.id, { result: "submitted" }, day(0));
    return found;
  }

  test("after the turnaround, a recheck visits the listing; gone means removed", () => {
    const { listingId, url } = submitted();
    expect(nextJob(ctx, { kind: "recheck" }, day(2)).job).toBeNull();
    const r = nextJob(ctx, { kind: "recheck" }, day(3)).job as ScanJob;
    expect(r.purpose).toBe("recheck");
    expect(r.recheck?.urls).toEqual([url]);
    expect(r.playbook).toBe("agents/skills/recheck.md");
    const out = reportScanJob(r.id, { result: "not_found" }, day(3));
    expect(out.rechecked).toEqual([{ listingId, outcome: "removed", status: "removed" }]);
    expect(statusOf(listingId)).toBe("removed");
  });

  test("a recheck the site blocks is answered by the person's own search", () => {
    const { listingId, url } = submitted();
    const r = nextJob(ctx, { kind: "recheck" }, day(3)).job as ScanJob;
    reportScanJob(r.id, { result: "blocked" }, day(3));
    const t = listTasks(asPerson(), { guide: true, now: day(3) }).find((x) => x.kind === "search")!;
    expect(t.guide!.links.map((l) => l.url)).toContain(url);
    completeTask(asPerson(), t.id, { decision: "found", urls: [url] }, day(3));
    // Still up: filed again.
    expect(statusOf(listingId)).toBe("found");
  });

  test("still listed means file again, until the attempts run out", () => {
    const { listingId, url } = submitted();
    let when = day(3);
    for (let i = 1; i <= MAX_OPT_OUT_ATTEMPTS; i++) {
      const r = nextJob(ctx, { kind: "recheck" }, when).job as ScanJob;
      reportScanJob(r.id, { result: "found", listings: [{ url, matched: ["name"], confidence: 90 }] }, when);
      if (i === MAX_OPT_OUT_ATTEMPTS) break;
      expect(statusOf(listingId)).toBe("found");
      const o = optOutOf(when)!;
      expect(o.listingId).toBe(listingId);
      reportOptOutJob(o.id, { result: "submitted" }, when);
      when = new Date(when.getTime() + 3 * 86_400_000);
    }
    expect(statusOf(listingId)).toBe("failed");
  });

  test("a confirmed parent opt-out triggers spot checks of its brands", () => {
    catalog({
      parentco: yaml("parentco", FORM("parentco")),
      childa: yaml("childa", FORM("childa"), "parent: parentco"),
      childb: yaml("childb", FORM("childb"), "parent: parentco"),
      childc: yaml("childc", FORM("childc"), "parent: parentco"),
    });
    jane();
    // Sweep everything first: parentco has a listing, the brands don't.
    findListing("parentco");
    for (let i = 0; i < 3; i++) reportScanJob(scanOf(day(0)).id, { result: "not_found" }, day(0));
    const o = optOutOf(day(0))!;
    reportOptOutJob(o.id, { result: "submitted" }, day(0));
    const r = nextJob(ctx, { kind: "recheck" }, day(3)).job as ScanJob;
    reportScanJob(r.id, { result: "not_found" }, day(3));

    const spot = [scanOf(day(3)), scanOf(day(3))];
    expect(spot.map((s) => [s.broker.slug, s.purpose])).toEqual([
      ["childa", "spot_check"],
      ["childb", "spot_check"],
    ]);
    expect(nextJob(ctx, { kind: "scan" }, day(3)).job).toBeNull();
  });
});

describe("people-only steps and IDs", () => {
  test("a broker whose opt-out is a phone call becomes a phone task, not a job", () => {
    catalog({
      callco: yaml(
        "callco",
        `  method: form\n  url: https://callco.com/optout\n  needs: [listing_url, phone]\n  steps:\n    - action: human\n      task: phone\n      say: "They call with a code."`,
      ),
    });
    jane();
    const { listingId } = findListing("callco");
    expect(countDue(ctx, day(0))).toBe(0);
    expect(listTasks(ctx)).toHaveLength(0); // counting doesn't queue tasks
    expect(optOutOf(day(0))).toBeNull();
    const t = listTasks(ctx)[0]!;
    expect(t.kind).toBe("phone");
    expect(t.notes).toContain("They call with a code.");
    expect(statusOf(listingId)).toBe("needs_human");
    expect(optOutOf(day(0))).toBeNull();
    expect(listTasks(ctx)).toHaveLength(1); // queued once
    completeTask(asPerson(), t.id, { decision: "done" }, day(0));
    expect(statusOf(listingId)).toBe("submitted");
  });

  test("a site that wants ID asks first, and every ask says how to stop asking", () => {
    catalog({ idco: yaml("idco", `${FORM("idco")}\n  needs_id: true`) });
    const p = jane();
    const { listingId } = findListing("idco");
    expect(optOutOf(day(0))).toBeNull();
    const ask = listTasks(ctx)[0]!;
    expect(ask.kind).toBe("approve");
    expect(ask.notes).toContain("optout.send_id_without_asking");
    expect(statusOf(listingId)).toBe("pending_approval");
    expect(() => completeTask(asPerson(), ask.id)).toThrow("needs --decision");
    completeTask(asPerson(), ask.id, { decision: "yes" }, day(0));

    const waiting = nextJob(ctx, { kind: "optout" }, day(0));
    expect(waiting.job).toBeNull();
    expect(waiting.skipped?.some((s) => s.reason.includes("redacted ID"))).toBe(true);

    const idFile = join(paths.dataDir, "..", "id.png");
    writeFileSync(idFile, "fake-id");
    setIdDocument(ctx, p.id, idFile);
    const filesDir = mkdtempSync(join(tmpdir(), "pd-files-"));
    const job = optOutOf(day(0), { filesDir })!;
    expect(job.files?.redactedId).toStartWith(filesDir);
    expect(existsSync(job.files!.redactedId!)).toBe(true);
    reportJob(ctx, job.id, { result: "submitted" }, day(0), { filesDir });
    expect(existsSync(job.files!.redactedId!)).toBe(false);
    rmSync(filesDir, { recursive: true, force: true });
  });

  test("no to the ID ask marks the listing failed; auto-send skips the ask", () => {
    catalog({ idco: yaml("idco", `${FORM("idco")}\n  needs_id: true`) });
    const p = jane();
    const { listingId } = findListing("idco");
    optOutOf(day(0));
    completeTask(asPerson(), listTasks(ctx)[0]!.id, { decision: "no" }, day(0));
    expect(statusOf(listingId)).toBe("failed");

    const idFile = join(paths.dataDir, "..", "id.png");
    writeFileSync(idFile, "fake-id");
    setIdDocument(ctx, p.id, idFile);
    setUserSetting(asPerson(), "optout.send_id_without_asking", "true");
    ctx.db.update(listing).set({ status: "found" }).where(eq(listing.id, listingId)).run();
    // The earlier "no" still stands for this listing.
    expect(optOutOf(day(0))).toBeNull();
    expect(() => setUserSetting(asPerson(), "optout.send_id_without_asking", "maybe")).toThrow("true or false");
  });

  test("brokers nobody can search get one opt-out per person, filed again after recheck_days", () => {
    catalog({ mktco: yaml("mktco", "  method: form\n  url: https://mktco.com/optout\n  needs: [name]", "", false) });
    jane();
    const job = optOutOf(day(0))!;
    expect(job.listingId).toBeUndefined();
    expect(job.fields).toEqual({ name: "Jane Q Doe" });
    reportOptOutJob(job.id, { result: "submitted" }, day(0));
    expect(ctx.db.select().from(removalRequest).where(eq(removalRequest.id, job.id)).get()!.dueBy).toBeNull();
    expect(optOutOf(day(29))).toBeNull();
    expect(optOutOf(day(30))?.broker.slug).toBe("mktco");
  });

  test("removing a person removes their sealed files", () => {
    const p = jane();
    const shot = join(paths.dataDir, "..", "shot.png");
    writeFileSync(shot, "png");
    const s = scanOf(day(0));
    reportScanJob(
      s.id,
      {
        result: "found",
        listings: [{ url: "https://formco.com/p/1", matched: ["name"], confidence: 90, evidence: shot }],
      },
      day(0),
    );
    setIdDocument(ctx, p.id, shot);
    const evidenceDir = join(paths.dataDir, "evidence");
    expect(readdirSync(evidenceDir).length).toBe(2);
    removePerson(ctx, p.id);
    expect(readdirSync(evidenceDir)).toEqual([]);
    expect(listListings(ctx)).toEqual([]);
  });
});

describe("tricky sites", () => {
  test("a listing a person found by hand is queued for opt-out", () => {
    const p = jane();
    nextJob(ctx, { kind: "scan" }, day(0)); // syncs the catalog
    const l = addListing(ctx, p.id, "formco", "https://www.formco.com/record/9");
    expect(l.status).toBe("found");
    expect(() => addListing(ctx, p.id, "formco", "https://formco.com/record/9")).toThrow("already recorded");
    expect(() => addListing(ctx, p.id, "formco", "https://evil.example/record/9")).toThrow("isn't on formco.com");
    expect(optOutOf(day(0))?.listingId).toBe(l.id);
  });

  test("one-per-email sites get a plus-address after the first listing", () => {
    catalog({ oneco: yaml("oneco", `${FORM("oneco")}\n  one_per_email: true`) });
    jane();
    const s = scanOf(day(0));
    reportScanJob(
      s.id,
      {
        result: "found",
        listings: [1, 2].map((n) => ({ url: `https://oneco.com/p/${n}`, matched: ["name", "age"], confidence: 90 })),
      },
      day(0),
    );
    const a = optOutOf(day(0))!;
    const b = optOutOf(day(0))!;
    expect(a.fields.optout_email).toBe("jane.optout@example.com");
    expect(b.fields.optout_email).toBe(`jane.optout+${b.listingId!.replace("_", "")}@example.com`);
  });
});

describe("review fixes", () => {
  test("agents can't answer tasks or turn on ID auto-send", () => {
    catalog({ idco: yaml("idco", `${FORM("idco")}\n  needs_id: true`) });
    jane();
    findListing("idco");
    queueHumanSteps(ctx, day(0));
    const ask = listTasks(ctx)[0]!;
    expect(ask.notes).not.toContain("pd settings");
    expect(() => completeTask(ctx, ask.id, { decision: "yes" })).toThrow("Only a person");
    expect(() => setUserSetting(ctx, "optout.send_id_without_asking", "true")).toThrow("Only a person");
  });

  test("human steps are queued even when no agent job is due", () => {
    catalog({ mailco: yaml("mailco", "  method: mail\n  needs: [name, address]", "", false) });
    jane();
    expect(countDue(ctx, day(0))).toBe(0);
    queueHumanSteps(ctx, day(0));
    expect(listTasks(ctx).map((t) => t.kind)).toEqual(["manual"]);
    queueHumanSteps(ctx, day(0));
    expect(listTasks(ctx)).toHaveLength(1);
  });

  test("California residents' opt-outs cite the CCPA, for agents and for people", () => {
    const ca = "jurisdictions: [AZ, CA]";
    catalog({
      mktco: yaml("mktco", "  method: form\n  url: https://mktco.com/optout\n  needs: [name]", ca, false),
      mailco: yaml("mailco", "  method: email\n  email: privacy@mailco.com\n  needs: [name]", ca, false),
      azonly: yaml(
        "azonly",
        "  method: form\n  url: https://azonly.com/optout\n  needs: [name]",
        "jurisdictions: [AZ]",
        false,
      ),
    });
    jane(true, "CA");
    const job = optOutOf(day(0))!;
    expect(job.broker.slug).toBe("mktco"); // azonly doesn't cover California
    expect(job.legal?.law).toBe("California Consumer Privacy Act (CCPA)");
    expect(job.legal?.reason).toContain("1798.105");
    const req = ctx.db.select().from(removalRequest).where(eq(removalRequest.id, job.id)).get()!;
    expect(req.legalBasis).toBe("state_law");
    expect(optOutOf(day(0))).toBeNull();
    queueHumanSteps(ctx, day(0));
    const [t] = listTasks(ctx);
    expect(t).toMatchObject({ kind: "manual", brokerSlug: "mailco" });
    expect(t!.notes).toContain("California Consumer Privacy Act");
  });

  test("other privacy-law states cite their own law", () => {
    catalog({ mktco: yaml("mktco", "  method: form\n  url: https://mktco.com/optout\n  needs: [name]", "", false) });
    jane(true, "TX");
    const job = optOutOf(day(0))!;
    expect(job.legal?.law).toBe("Texas Data Privacy and Security Act");
    expect(job.legal?.reason).toBe(
      "I live in Texas. Under the Texas Data Privacy and Security Act (Tex. Bus. & Com. Code ch. 541), I opt out of the sale of my personal data. Please also delete the personal data you hold about me.",
    );
  });

  test("Nevada's law covers data brokers only, and other states cite nothing", () => {
    catalog({
      mktco: yaml("mktco", "  method: form\n  url: https://mktco.com/optout\n  needs: [name]", "", false),
      genco: yaml("genco", "  method: form\n  url: https://genco.com/optout\n  needs: [name]", "", false).replace(
        "category: people_search",
        "category: genealogy",
      ),
    });
    const nv = jane(true, "NV");
    const jobs = [optOutOf(day(0))!, optOutOf(day(0))!];
    const legalOf = (slug: string) => jobs.find((j) => j.broker.slug === slug)?.legal;
    expect(legalOf("mktco")?.reason).toContain("NRS 603A.346");
    expect(legalOf("genco")).toBeUndefined();
    removePerson(ctx, nv.id);
    jane(true, "NY");
    expect(optOutOf(day(1))!.legal).toBeUndefined();
  });

  test("work contact sites go to a person, who knows the work email", () => {
    catalog({
      bizco: yaml("bizco", "  method: form\n  url: https://bizco.com/optout\n  needs: [email]", "", false).replace(
        "category: people_search",
        "category: b2b",
      ),
    });
    jane();
    expect(optOutOf(day(0))).toBeNull();
    queueHumanSteps(ctx, day(0));
    const [t] = listTasks(ctx);
    expect(t).toMatchObject({ kind: "manual", brokerSlug: "bizco" });
    expect(t!.notes).toContain("work address");
  });

  test("face search sites go to a person, never to an agent", () => {
    const face = yaml(
      "faceco",
      `  method: form\n  url: https://faceco.com/optout\n  needs_id: true\n  steps:\n    - action: human\n      task: id_upload\n      say: Upload a photo of your face and a redacted ID.`,
      "",
      false,
    ).replace("category: people_search", "category: face_search");
    catalog({ faceco: face });
    const p = jane();
    expect(optOutOf(day(0))).toBeNull();
    queueHumanSteps(ctx, day(0));
    const [t] = listTasks(ctx);
    expect(t).toMatchObject({ kind: "manual", brokerSlug: "faceco" });
    expect(t!.notes).toContain("photo of your face");
    expect(t!.notes).not.toContain("If asked why"); // Arizona: no law to cite
    // No search, so no scans or rechecks: agents never visit the site at all.
    expect(() => addListing(ctx, p.id, "faceco", "https://faceco.com/r/1")).toThrow("can't be searched");
    const searchable = yaml("faceco", "  method: form\n  url: https://faceco.com/optout").replace(
      "category: people_search",
      "category: face_search",
    );
    expect(() => brokerSchema.parse(parse(searchable))).toThrow("face search sites can't have a search");
    // An entry that doesn't list states (like an agent's draft) covers every enabled one.
    expect(coversJurisdiction(brokerSchema.parse(parse(yaml("natco", FORM("natco")))), "CA")).toBe(true);
  });

  test("awaiting confirmation asks a person to click the link, and rechecks after", () => {
    jane();
    const { listingId } = findListing();
    const job = optOutOf(day(0))!;
    const r = reportOptOutJob(job.id, { result: "awaiting_confirmation" }, day(0));
    expect(statusOf(listingId)).toBe("awaiting_confirmation");
    expect(nextJob(ctx, { kind: "recheck" }, day(10)).job).toBeNull(); // not before the click
    completeTask(asPerson(), r.tasks[0]!, { decision: "done" }, day(1));
    expect(statusOf(listingId)).toBe("submitted");
    expect((nextJob(ctx, { kind: "recheck" }, day(4)).job as ScanJob).purpose).toBe("recheck");
  });

  test("skipping a broker-wide step holds until recheck_days instead of looping daily", () => {
    catalog({ mktco: yaml("mktco", "  method: form\n  url: https://mktco.com/optout\n  needs: [name]", "", false) });
    jane();
    const a = optOutOf(day(0))!;
    const r = reportOptOutJob(a.id, { result: "blocked" }, day(0));
    completeTask(asPerson(), r.tasks[0]!, { decision: "skip" }, day(0));
    expect(optOutOf(day(2))).toBeNull();
    expect(optOutOf(day(31))?.broker.slug).toBe("mktco");
  });

  test("records behind an account are rechecked by a person", () => {
    catalog({
      acctco: yaml("acctco", FORM("acctco")).replace("  by: [name]", "  by: [name]\n  requires_account: true"),
    });
    const p = jane();
    const l = addListing(ctx, p.id, "acctco", "https://acctco.com/record/1");
    reportOptOutJob(optOutOf(day(0))!.id, { result: "submitted" }, day(0));
    expect(nextJob(ctx, {}, day(5)).job).toBeNull();
    const t = listTasks(ctx).find((x) => x.kind === "recheck")!;
    expect(() => completeTask(asPerson(), t.id)).toThrow("needs --decision");
    completeTask(asPerson(), t.id, { decision: "removed" }, day(5));
    expect(statusOf(l.id)).toBe("removed");
  });

  test("an expired job's redacted ID is deleted before the next job", () => {
    catalog({ idco: yaml("idco", `${FORM("idco")}\n  needs_id: true`) });
    const p = jane();
    findListing("idco");
    const idFile = join(paths.dataDir, "..", "id.png");
    writeFileSync(idFile, "fake-id");
    setIdDocument(ctx, p.id, idFile);
    setUserSetting(asPerson(), "optout.send_id_without_asking", "true");
    const a = optOutOf(day(0))!;
    expect(existsSync(a.files!.redactedId!)).toBe(true);
    const later = new Date(day(0).getTime() + 3 * 3_600_000);
    const b = optOutOf(later)!;
    expect(existsSync(a.files!.redactedId!)).toBe(false);
    expect(() => reportOptOutJob(a.id, { result: "submitted" }, later)).toThrow("expired");
    expect(existsSync(b.files!.redactedId!)).toBe(true); // b is still open
  });

  test("a form that needs a field the person doesn't have waits and says which", () => {
    catalog({
      dobco: yaml("dobco", "  method: form\n  url: https://dobco.com/optout\n  needs: [name, address]", "", false),
    });
    jane();
    const r = nextJob(ctx, { kind: "optout" }, day(0));
    expect(r.job).toBeNull();
    expect(r.skipped?.find((s) => s.broker === "dobco")?.reason).toContain("address");
  });

  test("brands a parent lists under covers are spot-checked too; broker-wide brokers reject listing add", () => {
    catalog({
      parentco: yaml("parentco", FORM("parentco"), "covers: [brandco.com]"),
      brandco: yaml("brandco", FORM("brandco")),
      mktco: yaml("mktco", "  method: form\n  url: https://mktco.com/optout\n  needs: [name]", "", false),
    });
    const p = jane();
    expect(() => addListing(ctx, p.id, "mktco", "https://mktco.com/x")).toThrow("can't be searched");
    findListing("parentco");
    reportScanJob(scanOf(day(0)).id, { result: "not_found" }, day(0));
    const o = nextJob(ctx, { kind: "optout" }, day(0)).job as OptOutJob;
    expect(o.broker.slug).toBe("parentco"); // parents first
    reportOptOutJob(o.id, { result: "submitted" }, day(0));
    reportScanJob((nextJob(ctx, { kind: "recheck" }, day(3)).job as ScanJob).id, { result: "not_found" }, day(3));
    const spot = scanOf(day(3));
    expect([spot.broker.slug, spot.purpose]).toEqual(["brandco", "spot_check"]);
  });
});

describe("reappearance", () => {
  test("a removed listing found again tells the person and is filed again", () => {
    jane();
    const { listingId, url } = findListing();
    reportOptOutJob(optOutOf(day(0))!.id, { result: "submitted" }, day(0));
    reportScanJob((nextJob(ctx, { kind: "recheck" }, day(3)).job as ScanJob).id, { result: "not_found" }, day(3));
    expect(statusOf(listingId)).toBe("removed");
    const s = nextJob(ctx, { kind: "scan" }, day(40)).job as ScanJob;
    reportScanJob(s.id, { result: "found", listings: [{ url, matched: ["name"], confidence: 90 }] }, day(40));
    expect(statusOf(listingId)).toBe("reappeared");
    expect(listTasks(ctx).map((t) => t.kind)).toEqual(["notice"]);
    expect(optOutOf(day(40))?.listingId).toBe(listingId); // the notice doesn't hold it up
  });
});

describe("opting out through a parent site", () => {
  const PARENT = "  method: form\n  url: https://parentco.com/optout\n  needs: [name, optout_email]";
  beforeEach(() => {
    catalog({
      parentco: yaml("parentco", PARENT),
      childco: yaml("childco", "  method: parent", "parent: parentco"),
    });
  });

  /** Sweeps both sites; childco lists Jane at `url`. */
  function sweep(when: Date, url = "https://childco.com/p/jane-q-doe-1") {
    let listingId = "";
    for (let s = nextJob(ctx, { kind: "scan" }, when).job as ScanJob | null; s; ) {
      if (s.broker.slug === "childco") {
        const r = reportScanJob(
          s.id,
          { result: "found", listings: [{ url, matched: ["name", "age"], confidence: 90 }] },
          when,
        );
        listingId = r.listings[0]!.id;
      } else reportScanJob(s.id, { result: "not_found" }, when);
      s = nextJob(ctx, { kind: "scan" }, when).job as ScanJob | null;
    }
    return listingId;
  }

  function childListing() {
    const p = jane();
    return { p, listingId: sweep(day(0)) };
  }

  const requestsAt = (slug: string) =>
    ctx.db.select().from(removalRequest).where(eq(removalRequest.brokerSlug, slug)).all();

  test("a brand's listing is filed once at its parent, and counts as sent there once the parent's is through", () => {
    const { listingId } = childListing();
    const job = optOutOf(day(0))!;
    expect(job.broker.slug).toBe("parentco");
    expect(job.listingId).toBeUndefined();
    expect(job.fields).toEqual({ name: "Jane Q Doe", optout_email: "jane.optout@example.com" });
    expect(optOutOf(day(0))).toBeNull(); // nothing at childco itself

    reportOptOutJob(job.id, { result: "submitted" }, day(0));
    expect(optOutOf(day(1))).toBeNull();
    expect(statusOf(listingId)).toBe("submitted");
    const [viaParent] = requestsAt("childco");
    expect(viaParent).toMatchObject({ method: "parent", result: "submitted", listingId });
    expect(viaParent!.dueBy).toBe(new Date(day(1).getTime() + 3 * 86_400_000).toISOString());
  });

  test("a brand's listing nobody has confirmed is not filed at its parent", () => {
    const p = jane();
    let s = nextJob(ctx, { kind: "scan" }, day(0)).job as ScanJob | null;
    while (s) {
      const listings =
        s.broker.slug === "childco"
          ? [{ url: "https://childco.com/p/jane-maybe", matched: ["name"], confidence: 40 }]
          : [];
      reportScanJob(s.id, listings.length ? { result: "found", listings } : { result: "not_found" }, day(0));
      s = nextJob(ctx, { kind: "scan" }, day(0)).job as ScanJob | null;
    }
    expect(listTasks(ctx, { personId: p.id }).map((t) => t.kind)).toEqual(["review_match"]);
    expect(optOutOf(day(0))).toBeNull();
    expect(listTasks(ctx).map((t) => t.kind)).toEqual(["review_match"]);
  });

  test("a listing blocked on the brand's own form before it moved to its parent is filed at the parent, and the block's task closes", () => {
    catalog({
      parentco: yaml("parentco", PARENT),
      childco: yaml("childco", "  method: form\n  url: https://childco.com/optout\n  needs: [listing_url]"),
    });
    const { listingId } = childListing();
    // The brand's own form blocks the agent at today's pipeline, so it's the person's task.
    const own = optOutOf(day(0))!;
    expect(own.broker.slug).toBe("childco");
    reportOptOutJob(own.id, { result: "blocked" }, day(0));
    expect(statusOf(listingId)).toBe("needs_human");
    expect(listTasks(ctx).map((t) => t.kind)).toEqual(["captcha"]);

    // A catalog update moves the brand to its parent; the next run files there.
    catalog({ parentco: yaml("parentco", PARENT), childco: yaml("childco", "  method: parent", "parent: parentco") });
    const job = optOutOf(day(1))!;
    expect(job.broker.slug).toBe("parentco");
    reportOptOutJob(job.id, { result: "submitted" }, day(1));
    queueHumanSteps(ctx, day(1));
    expect(statusOf(listingId)).toBe("submitted");
    expect(listTasks(ctx)).toHaveLength(0);
    const closed = ctx.db.select().from(task).where(eq(task.kind, "captcha")).get()!;
    expect(closed.decision).toBe("parent");
  });

  test("a brand's own step left for a person (a call) is moot once it moves to its parent, even if the parent refuses", () => {
    catalog({
      parentco: yaml("parentco", PARENT),
      childco: yaml("childco", "  method: form\n  url: https://childco.com/optout\n  needs: [listing_url]"),
    });
    const { listingId } = childListing();
    reportOptOutJob(optOutOf(day(0))!.id, { result: "needs_human", step: "phone" }, day(0));
    expect(listTasks(ctx).map((t) => t.kind)).toEqual(["phone"]);
    catalog({ parentco: yaml("parentco", PARENT), childco: yaml("childco", "  method: parent", "parent: parentco") });
    reportOptOutJob(optOutOf(day(1))!.id, { result: "refused" }, day(1));
    queueHumanSteps(ctx, day(1));
    expect(statusOf(listingId)).toBe("failed");
    expect(listTasks(ctx)).toHaveLength(0);
    expect(ctx.db.select().from(task).where(eq(task.kind, "phone")).get()!.decision).toBe("parent_refused");
  });

  test("while the parent's opt-out waits on its email link, the brand's listing waits too", () => {
    const { listingId } = childListing();
    const job = optOutOf(day(0))!;
    reportOptOutJob(job.id, { result: "awaiting_confirmation" }, day(0));
    expect(optOutOf(day(1))).toBeNull();
    expect(statusOf(listingId)).toBe("found");
    expect(requestsAt("childco")).toHaveLength(0);
  });

  test("a refusal at the parent fails the brand's listing", () => {
    const { listingId } = childListing();
    reportOptOutJob(optOutOf(day(0))!.id, { result: "refused" }, day(0));
    queueHumanSteps(ctx, day(1));
    expect(statusOf(listingId)).toBe("failed");
  });

  test("an error at the parent is filed again a day later", () => {
    childListing();
    reportOptOutJob(optOutOf(day(0))!.id, { result: "error" }, day(0));
    expect(optOutOf(new Date(day(0).getTime() + 3_600_000))).toBeNull();
    expect(optOutOf(day(2))?.broker.slug).toBe("parentco");
  });

  test("still listed after the turnaround: the parent's opt-out is filed again", () => {
    const { listingId } = childListing();
    reportOptOutJob(optOutOf(day(0))!.id, { result: "submitted" }, day(0));
    optOutOf(day(1));
    const r = nextJob(ctx, { kind: "recheck" }, day(4)).job as ScanJob;
    expect(r.broker.slug).toBe("childco");
    const url = "https://childco.com/p/jane-q-doe-1";
    reportScanJob(r.id, { result: "found", listings: [{ url, matched: ["name"], confidence: 90 }] }, day(4));
    expect(statusOf(listingId)).toBe("found");
    expect(optOutOf(day(4))?.broker.slug).toBe("parentco");
  });

  test("a parent job whose lease lapsed unreported is handed out again", () => {
    childListing();
    expect(optOutOf(day(0))?.broker.slug).toBe("parentco"); // never reported
    expect(optOutOf(day(1))?.broker.slug).toBe("parentco");
  });

  test("brands found one after another share one parent opt-out in flight", () => {
    catalog({
      parentco: yaml("parentco", PARENT),
      childco: yaml("childco", "  method: parent", "parent: parentco"),
      otherco: yaml("otherco", "  method: parent", "parent: parentco"),
    });
    const p = jane();
    setMailbox(ctx, p.id, { host: "imap.example.com", port: 993, user: "jane", password: "pw", secure: true });
    for (
      let s = scanOf(day(0)) as ScanJob | null;
      s;
      s = nextJob(ctx, { kind: "scan" }, day(0)).job as ScanJob | null
    ) {
      const url = `https://${s.broker.slug}.com/p/jane-q-doe-1`;
      reportScanJob(
        s.id,
        s.broker.slug === "parentco"
          ? { result: "not_found" }
          : { result: "found", listings: [{ url, matched: ["name", "age"], confidence: 90 }] },
        day(0),
      );
      const job = optOutOf(day(0));
      if (job) reportOptOutJob(job.id, { result: "awaiting_confirmation" }, day(0));
    }
    expect(optOutOf(day(0))).toBeNull();
    expect(requestsAt("parentco")).toHaveLength(1);
  });

  test("the catalog refuses a parent opt-out with no parent", () => {
    const entry = parse(yaml("childco", "  method: parent"));
    expect(brokerSchema.safeParse(entry).success).toBe(false);
  });
});
