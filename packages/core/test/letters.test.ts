import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { setAutopilot } from "../src/autopilot-switch";
import {
  blankLetter,
  complaintFor,
  forgetReply,
  getCase,
  letterFor,
  listCases,
  taughtRules,
  teachReply,
} from "../src/cases";
import {
  askCompany,
  type Company,
  companyListState,
  listCompanies,
  readRegistry,
  refreshRegistry,
  setCompanyChoice,
  syncCompanies,
} from "../src/companies";
import { dueCompanyForms, FORMS_PER_DAY } from "../src/company-forms";
import { type Context, initialize, openContext } from "../src/context";
import { broker, mailMessage, privacyCase, removalRequest, task } from "../src/db/schema";
import type { OutgoingMail } from "../src/email-optouts";
import { runLetters } from "../src/follow-ups";
import { countDue, nextJob, type OptOutJob, reportJob } from "../src/jobs";
import { LETTERS_PER_DAY, LETTERS_PER_TICK } from "../src/letters";
import { checkMail, type InboxMessage } from "../src/mail";
import { setAccounts } from "../src/once-steps";
import { addPerson, setMailbox, setOptOutEmail } from "../src/people";
import { setUserSetting } from "../src/settings-keys";
import { quietMonitoring, tempPaths } from "./helpers";

let paths: ReturnType<typeof tempPaths>;
let catalogDir: string;
let ctx: Context;
/** Someone in the household, for the choices only a person may make. */
let owner: Context;

const at = (days: number, hours = 0) => new Date(Date.UTC(2026, 11, 6 + days, 12 + hours));

const company = (n: number, over: Partial<Company> = {}): Company => ({
  ids: [`ca-${n}`],
  name: `Data ${n}`,
  kind: "marketing",
  domains: [`data${n}.example.com`.replace(".example.com", "-co.com")],
  email: `privacy@data${n}-co.com`,
  ...over,
});

beforeEach(async () => {
  paths = tempPaths();
  catalogDir = mkdtempSync(join(tmpdir(), "pd-brokers-"));
  process.env.PD_BROKERS_DIR = catalogDir;
  writeFileSync(
    join(catalogDir, "bigco.yaml"),
    `slug: bigco
name: Big Co
domain: bigco.com
category: marketing
tier: 1
covers: [bigco-brand.com]
opt_out: { method: phone, phone: "602-555-0199" }
recheck_days: 90
sources: [{ title: test, url: "https://example.org" }]
`,
  );
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "pd-scheduler");
  owner = { ...ctx, actor: "cli" };
});
afterEach(() => {
  paths.cleanup();
  rmSync(catalogDir, { recursive: true, force: true });
  delete process.env.PD_BROKERS_DIR;
});

function jane(jurisdiction = "AZ", extra: { kind: "email" | "phone" | "address"; value: string }[] = []) {
  const p = addPerson(ctx, {
    displayName: "Jane",
    jurisdiction,
    consent: true,
    identifiers: [
      { kind: "name", value: "Jane Q Doe" },
      { kind: "city", value: "Tempe, AZ" },
      { kind: "email", value: "jane@example.com" },
      { kind: "email", value: "jane.old@example.com" },
      ...extra,
    ],
  });
  setOptOutEmail(ctx, p.id, "jane.optout@example.com");
  setMailbox(ctx, p.id, {
    host: "imap.example.com",
    port: 993,
    user: "jane",
    password: "pw",
    secure: true,
    send: { host: "smtp.example.com", port: 465, secure: true },
  });
  quietMonitoring(ctx, p.id);
  return p;
}

/** The outside world: what was sent, and what companies answer. */
function world() {
  const sent: OutgoingMail[] = [];
  let failWith: unknown = null;
  let n = 0;
  const deps = {
    send: async (_box: unknown, mail: OutgoingMail) => {
      if (failWith) throw failWith;
      sent.push(mail);
    },
    takesMail: async (domain: string) => domain !== "gone-co.com",
  };
  return {
    sent,
    deps,
    fail: (e: unknown) => {
      failWith = e;
    },
    /** A company's answer to a letter, signed by its own domain unless told otherwise. */
    answer: async (to: OutgoingMail, text: string, now: Date, over: Partial<InboxMessage> = {}) => {
      const from = over.from ?? to.to;
      const m: InboxMessage = {
        id: `<reply-${++n}@test>`,
        from,
        to: [to.replyTo],
        folder: "inbox",
        date: now,
        subject: `Re: ${to.subject}`,
        text,
        dkimPass: [from.split("@")[1]!],
        inReplyTo: to.messageId,
        references: [to.messageId],
        ...over,
      };
      await checkMail(ctx, now, async () => [m]);
      return runLetters(ctx, now, deps);
    },
  };
}

const cases = () => ctx.db.select().from(privacyCase).all();
const theCase = () => cases()[0]!;
const actions = () =>
  ctx.db
    .select({ a: mailMessage.action, m: mailMessage.meaning })
    .from(mailMessage)
    .where(eq(mailMessage.direction, "received"))
    .all();

/** Switched on, with one company that got its first letter. */
async function written(jurisdiction = "AZ", over: Partial<Company> = {}, extra: Parameters<typeof jane>[1] = []) {
  const p = jane(jurisdiction, extra);
  setAutopilot(owner, true, at(0));
  syncCompanies(ctx, [company(1, over)]);
  const w = world();
  await runLetters(ctx, at(0), w.deps);
  expect(w.sent).toHaveLength(1);
  return { p, w, first: w.sent[0]! };
}

describe("the switch", () => {
  test("nothing goes to the new companies until someone turns it on, whatever the inbox may already send", async () => {
    jane();
    const w = world();
    expect(syncCompanies(ctx, [company(1)])).toBeNull();
    expect(await runLetters(ctx, at(0), w.deps)).toMatchObject({ sent: 0 });
    expect(dueCompanyForms(ctx, {}, at(0))).toEqual([]);
    expect(await refreshRegistry(ctx, at(0), (() => expect.unreachable()) as never)).toBeNull();
    expect(w.sent).toHaveLength(0);
  });

  test("an agent can't turn it on", () => {
    expect(() => setAutopilot({ ...ctx, actor: "claude-code" }, true)).toThrow();
  });

  test("off stops letters, follow-ups and jobs at once", async () => {
    const { w } = await written();
    setAutopilot(owner, false);
    await runLetters(ctx, at(60), w.deps);
    expect(w.sent).toHaveLength(1);
    expect(countDue(ctx, at(60))).toBe(0);
    expect(nextJob(ctx, {}, at(60))).toMatchObject({ job: null, reason: expect.stringContaining("switched off") });
  });

  test("turning it on settles what was waiting on someone, and nothing new waits", async () => {
    jane();
    nextJob(ctx, {}, at(0)); // The phone-only site becomes a task.
    expect(ctx.db.select().from(task).get()!.doneAt).toBeNull();
    setAutopilot(owner, true, at(1));
    const t = ctx.db.select().from(task).get()!;
    expect(t).toMatchObject({ decision: "auto", closedWhy: expect.stringContaining("by phone") });
    nextJob(ctx, {}, at(200));
    expect(
      ctx.db
        .select()
        .from(task)
        .all()
        .every((x) => x.doneAt),
    ).toBe(true);
  });
});

describe("first letters", () => {
  test("one letter a company, with every address, no street or phone, and no law Arizona doesn't have", async () => {
    const { first } = await written("AZ", {}, [
      { kind: "phone", value: "6025550100" },
      { kind: "address", value: "1 Test St, Tempe, AZ 85281" },
    ]);
    expect(first).toMatchObject({ to: "privacy@data1-co.com", from: "jane.optout@example.com" });
    expect(first.text).toContain("jane@example.com; jane.old@example.com");
    expect(first.text).toContain("Tempe, AZ");
    for (const secret of ["6025550100", "555", "Test St"]) expect(first.text).not.toContain(secret);
    expect(first.text).not.toMatch(/\blaw\b|\bAct\b|\bright\b|§/);
    expect(first.subject).toContain(theCase().ref);
    expect(theCase()).toMatchObject({ state: "waiting", toAddress: "privacy@data1-co.com" });
  });

  test("a Californian's letter cites the law that covers them", async () => {
    const { first } = await written("CA");
    expect(first.text).toContain("California Consumer Privacy Act");
  });

  test("no company hears twice, until half a year after it closed", async () => {
    const { w } = await written();
    for (const d of [1, 2, 20]) await runLetters(ctx, at(d), w.deps);
    expect(w.sent).toHaveLength(1);
    await w.answer(w.sent[0]!, "We have deleted your personal information.", at(21));
    await runLetters(ctx, at(100), w.deps);
    expect(w.sent).toHaveLength(1);
    await runLetters(ctx, at(21 + 181), w.deps);
    expect(w.sent).toHaveLength(2);
  });

  test("companies at one address share a letter that names them all", async () => {
    jane();
    setAutopilot(owner, true);
    syncCompanies(ctx, [company(1), company(2, { email: "privacy@data1-co.com" })]);
    const w = world();
    await runLetters(ctx, at(0), w.deps);
    await runLetters(ctx, at(1), w.deps);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.text).toContain("Data 2");
    expect(theCase().alsoFor).toEqual(["co-ca-2"]);
  });

  test("goes a few an hour and so many a day, people search first", async () => {
    jane();
    setAutopilot(owner, true);
    const many = Array.from({ length: LETTERS_PER_DAY + 20 }, (_, i) => company(i + 1));
    syncCompanies(ctx, [...many, company(999, { kind: "people-search" })]);
    const w = world();
    await runLetters(ctx, at(0), w.deps);
    expect(w.sent).toHaveLength(LETTERS_PER_TICK);
    expect(w.sent[0]!.to).toBe("privacy@data999-co.com");
    for (let h = 1; h < 24; h++) await runLetters(ctx, at(0, h), w.deps);
    expect(w.sent).toHaveLength(LETTERS_PER_DAY);
    await runLetters(ctx, at(1, 1), w.deps);
    expect(w.sent.length).toBeGreaterThan(LETTERS_PER_DAY);
  });

  test("the setup choice leaves companies out, and the catalog's own sites are never written to twice", async () => {
    jane();
    setAutopilot(owner, true);
    nextJob(ctx, { kind: "scan" }, at(0)); // Loads the catalog.
    syncCompanies(ctx, [
      company(1, { kind: "work-contacts" }),
      company(2, { domains: ["bigco-brand.com"], email: "privacy@bigco-brand.com" }),
      company(3, { ids: ["more-three"] }),
      company(4, { states: ["CA"] }),
      company(5),
      company(6),
    ]);
    setCompanyChoice(owner, { registeredOnly: true, skip: ["co-ca-6"] });
    const w = world();
    await runLetters(ctx, at(0), w.deps);
    expect(w.sent.map((m) => m.to)).toEqual(["privacy@data5-co.com"]);
  });

  test("asking one company, or leaving it out, keeps everyone else's choice", () => {
    askCompany(owner, "co-one", false);
    askCompany(owner, "co-two", false);
    expect(askCompany(owner, "co-one", true).skip).toEqual(["co-two"]);
    expect(() => askCompany(ctx, "co-two", true)).toThrow();
  });

  test("an inbox that can't send stops the rest, and the letter goes a day later", async () => {
    jane();
    setAutopilot(owner, true);
    syncCompanies(ctx, [company(1), company(2)]);
    const w = world();
    w.fail(Object.assign(new Error("535 no"), { code: "EAUTH", responseCode: 535 }));
    expect(await runLetters(ctx, at(0), w.deps)).toMatchObject({ sent: 0, failed: 1 });
    expect(cases()).toHaveLength(0);
    w.fail(null);
    await runLetters(ctx, at(0, 1), w.deps);
    expect(w.sent.map((m) => m.to)).toEqual(["privacy@data2-co.com"]);
    await runLetters(ctx, at(1, 1), w.deps);
    expect(w.sent).toHaveLength(2);
  });

  test("a letter that was going out when the app stopped isn't sent again", async () => {
    const p = jane();
    setAutopilot(owner, true);
    syncCompanies(ctx, [company(1)]);
    ctx.db
      .insert(removalRequest)
      .values({
        id: "opt_halfway",
        personId: p.id,
        brokerSlug: "co-ca-1",
        method: "email",
        agent: "test",
        issuedAt: at(0).toISOString(),
      })
      .run();
    const w = world();
    await runLetters(ctx, at(2), w.deps);
    expect(w.sent).toHaveLength(0);
  });

  test("a dead address goes to the company's form, or is closed as unreachable", async () => {
    jane();
    setAutopilot(owner, true);
    const gone = { domains: ["gone-co.com"], email: "privacy@gone-co.com" };
    syncCompanies(ctx, [
      company(1, gone),
      company(2, { ...gone, email: "x@gone-co.com", page: "https://gone-co.com/f" }),
    ]);
    const w = world();
    expect(await runLetters(ctx, at(0), w.deps)).toMatchObject({ sent: 0, unreachable: 2 });
    expect(
      cases()
        .map((c) => c.outcome ?? c.state)
        .sort(),
    ).toEqual(["form", "unreachable"]);
  });

  test("a carrier the person uses is asked to stop selling, not to end the service", async () => {
    const p = jane();
    setAutopilot(owner, true);
    setAccounts(owner, p.id, { carriers: ["cricket-wireless"], platforms: [] });
    const w = world();
    await runLetters(ctx, at(0), w.deps);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.text).toContain("keep my account and my service as they are");
  });
});

describe("answers", () => {
  test.each([
    ["We have deleted your personal information from our systems.", "deleted"],
    ["You have been opted out.", "opted_out"],
    ["We were unable to locate any matching records.", "no_record"],
  ])("%s closes it", async (text, outcome) => {
    const { w, first } = await written();
    await w.answer(first, text, at(2));
    expect(theCase()).toMatchObject({ state: "closed", outcome });
    expect(w.sent).toHaveLength(1);
  });

  test("a stranger's mail changes nothing, even naming the company", async () => {
    const { w, first } = await written();
    const forged = { dkimPass: [], inReplyTo: undefined, references: [], subject: "Your request" };
    await w.answer(first, "We have deleted your personal information.", at(2), forged);
    expect(theCase().state).toBe("waiting");
    expect(actions()).toEqual([{ a: "unverified", m: "done" }]);
  });

  test("a demand for ID is refused once, and the ID only follows when the household chose that", async () => {
    const { w, first } = await written();
    const ask = "Please send a copy of your driver's license to verify your identity.";
    await w.answer(first, ask, at(2));
    expect(w.sent[1]!.text).toContain("I'd rather not send one");
    expect(w.sent[1]).toMatchObject({ inReplyTo: "<reply-1@test>" });
    await w.answer(first, ask, at(3));
    expect(w.sent).toHaveLength(2);
    expect(w.sent[1]!.attachments).toBeUndefined();
  });

  test("details go only with the setup choice, only the ones asked for, and only once", async () => {
    const extra = [
      { kind: "phone" as const, value: "6025550100" },
      { kind: "address" as const, value: "1 Test St, Tempe, AZ 85281" },
    ];
    const { p, w, first } = await written("AZ", {}, extra);
    const ask = "We need your phone number to find your record.";
    await w.answer(first, ask, at(2));
    expect(w.sent[1]!.text).not.toContain("6025550100");
    setUserSetting(owner, "letters.share_details", "true", p.id);
    await w.answer(first, ask, at(3));
    expect(w.sent[2]!.text).toContain("6025550100");
    expect(w.sent[2]!.text).not.toContain("Test St");
    await w.answer(first, ask, at(4));
    expect(w.sent).toHaveLength(3);
  });

  test("details never go to an address outside the company, even in its own thread", async () => {
    const { p, w, first } = await written("AZ", {}, [{ kind: "phone", value: "6025550100" }]);
    setUserSetting(owner, "letters.share_details", "true", p.id);
    await w.answer(first, "We need your phone number to find your record.", at(2), { from: "someone@elsewhere.net" });
    expect(w.sent[1]!.to).toBe("privacy@data1-co.com");
    expect(w.sent[1]!.text).not.toContain("6025550100");
  });

  test("a help desk account anyone could open isn't the company, and details go to no help desk", async () => {
    const extra = [{ kind: "phone" as const, value: "6025550100" }];
    const { p, w, first } = await written("AZ", { page: "https://data1-co.com/privacy" }, extra);
    setUserSetting(owner, "letters.share_details", "true", p.id);
    const ask = "We need your phone number to find your record.";
    await w.answer(first, ask, at(2), { from: "support@someone-else.zendesk.com" });
    expect(w.sent[1]!.to).toBe("privacy@data1-co.com");
    await w.answer(first, "Please use our form: https://someone-else.zendesk.com/form", at(3));
    expect(theCase()).toMatchObject({ state: "form", formUrl: "https://data1-co.com/privacy" });
    expect(w.sent.map((m) => m.text).join()).not.toContain("6025550100");
  });

  test("the company's own help desk gets an answer, without details", async () => {
    const extra = [{ kind: "phone" as const, value: "6025550100" }];
    const { p, w, first } = await written("AZ", {}, extra);
    setUserSetting(owner, "letters.share_details", "true", p.id);
    await w.answer(first, "We need your phone number to find your record.", at(2), {
      from: "support@data1-co.zendesk.com",
    });
    expect(w.sent[1]!.to).toBe("support@data1-co.zendesk.com");
    expect(w.sent[1]!.text).not.toContain("6025550100");
  });

  test("a confirmation for one address asks about the others", async () => {
    const { w, first } = await written();
    await w.answer(first, "We have deleted all data associated with jane@example.com.", at(2));
    expect(w.sent[1]!.text).toContain("jane.old@example.com");
    expect(theCase().state).toBe("answered");
  });

  test("a new address counts only on the company's own domain", async () => {
    const { w, first } = await written();
    const moved = (a: string) => `This mailbox is no longer monitored. Please send privacy requests to ${a} instead.`;
    await w.answer(first, moved("privacy@evil.net"), at(2));
    expect(w.sent).toHaveLength(1);
    await w.answer(first, moved("requests@data1-co.com"), at(3));
    expect(w.sent[1]).toMatchObject({ to: "requests@data1-co.com", text: first.text });
  });

  test("a bounce moves on to the form", async () => {
    const { w, first } = await written("AZ", { page: "https://data1-co.com/privacy" });
    await w.answer(first, "Address not found. Your message wasn't delivered to privacy@data1-co.com", at(1), {
      from: "mailer-daemon@googlemail.com",
      subject: "Delivery Status Notification (Failure)",
      inReplyTo: undefined,
      references: [],
    });
    expect(theCase()).toMatchObject({ state: "form", formUrl: "https://data1-co.com/privacy" });
  });
});

describe("silence and refusal", () => {
  test("Arizona: one reminder, then closed, with no threat it can't make", async () => {
    const { w } = await written();
    await runLetters(ctx, at(29), w.deps);
    expect(w.sent).toHaveLength(1);
    await runLetters(ctx, at(31), w.deps);
    await runLetters(ctx, at(32), w.deps);
    expect(w.sent).toHaveLength(2);
    expect(w.sent[1]!.text).toContain("31 days ago");
    await runLetters(ctx, at(46), w.deps);
    expect(w.sent).toHaveLength(2);
    expect(theCase()).toMatchObject({ state: "closed", outcome: "no_answer", complaintAt: null });
  });

  test("an address that stopped working ends it, instead of a try every hour", async () => {
    const { w } = await written();
    w.fail(Object.assign(new Error("550 no such user"), { code: "EENVELOPE", responseCode: 550, command: "RCPT TO" }));
    await runLetters(ctx, at(31), w.deps);
    expect(theCase()).toMatchObject({ state: "closed", outcome: "unreachable" });
  });

  test("California: the law's 45 days, a reminder, a final notice, and a complaint ready but never filed", async () => {
    const { w } = await written("CA");
    await runLetters(ctx, at(44), w.deps);
    expect(w.sent).toHaveLength(1);
    await runLetters(ctx, at(46), w.deps);
    await runLetters(ctx, at(61), w.deps);
    expect(w.sent).toHaveLength(3);
    expect(w.sent[2]!.text).toContain("California Privacy Protection Agency");
    await runLetters(ctx, at(69), w.deps);
    expect(w.sent).toHaveLength(3);
    expect(theCase()).toMatchObject({ outcome: "no_answer", complaintAt: at(69).toISOString() });
  });

  test("a refusal is answered once, then closed where no law helps", async () => {
    const { w, first } = await written();
    const no = "We are declining your request because you are not a California resident.";
    await w.answer(first, no, at(2));
    expect(w.sent).toHaveLength(2);
    await w.answer(first, no, at(4));
    expect(w.sent).toHaveLength(2);
    expect(theCase().outcome).toBe("refused");
  });
});

describe("forms", () => {
  test("a company with only a form becomes an agent's job, and how it went moves its case on", async () => {
    jane();
    setAutopilot(owner, true);
    const forms = Array.from({ length: FORMS_PER_DAY + 2 }, (_, i) =>
      company(i + 1, { email: undefined, page: `https://data${i + 1}-co.com/privacy` }),
    );
    syncCompanies(ctx, forms);
    expect(dueCompanyForms(ctx, {}, at(0))).toHaveLength(FORMS_PER_DAY);
    const job = nextJob(ctx, { kind: "optout" }, at(0)).job as OptOutJob;
    expect(job.broker.optOut).toMatchObject({ method: "form", url: "https://data1-co.com/privacy" });
    expect(Object.keys(job.fields).sort()).toEqual(["city", "name", "optout_email"]);
    reportJob(ctx, job.id, { result: "submitted" }, at(0));
    expect(theCase()).toMatchObject({ state: "received", requestId: job.id });
    // A company with no address can't be asked how it went.
    await runLetters(ctx, at(31), world().deps);
    expect(theCase().outcome).toBe("form_filed");
  });

  test("their form didn't work: they get a letter that says so, and nobody a task", async () => {
    const { w, first } = await written("AZ", { page: "https://data1-co.com/privacy" });
    await w.answer(first, "We only accept requests submitted through our privacy form.", at(1));
    expect(theCase().state).toBe("form");
    const job = nextJob(ctx, { kind: "optout" }, at(1)).job as OptOutJob;
    reportJob(ctx, job.id, { result: "needs_human", step: "manual" }, at(1, 1));
    await runLetters(ctx, at(1, 2), w.deps);
    expect(w.sent[1]!.text).toContain("didn't work for me");
    expect(ctx.db.select().from(task).where(eq(task.brokerSlug, "co-ca-1")).all()).toHaveLength(0);
  });
});

describe("California's registry", () => {
  const head =
    '"Broker ID","Data Broker Name","Data Broker Primary Contact Email Address","Data Broker Primary Website","Website where consumers find how consumers can exercise their rights"';
  const rows = (n: number) =>
    Array.from(
      { length: n },
      (_, i) => `${i + 1},"Data ${i + 1}, Inc.",privacy@data${i + 1}-co.com,data${i + 1}-co.com,`,
    );
  const file = [head, ...rows(120)].join("\n");

  test("adds companies registered since, and never doubles one it knows", async () => {
    jane();
    setAutopilot(owner, true);
    const r = await refreshRegistry(ctx, at(0), (async () => new Response(file)) as unknown as typeof fetch);
    expect(r).toMatchObject({ ok: true, rows: 120 });
    // Known by its number, and by its name under another number.
    syncCompanies(ctx, [company(1), company(2, { ids: ["tx-7"] })]);
    const listed = ctx.db.select().from(broker).where(eq(broker.catalogVersion, "company-list")).all();
    expect(listed).toHaveLength(120);
    expect(await refreshRegistry(ctx, at(5), (() => expect.unreachable()) as never)).toBeNull();
  });

  test("a changed or empty file keeps the list from before and says why", async () => {
    expect(() => readRegistry("a,b\n1,2")).toThrow("columns");
    expect(() => readRegistry([head, ...rows(3)].join("\n"))).toThrow("empty");
    setAutopilot(owner, true);
    const r = await refreshRegistry(
      ctx,
      at(0),
      (async () => new Response("no", { status: 503 })) as unknown as typeof fetch,
    );
    expect(r).toMatchObject({ ok: false, problem: expect.stringContaining("503") });
  });
});

describe("the record", () => {
  test("shows where each request stands and what was said when, with nothing to do", async () => {
    const { p, w, first } = await written();
    await w.answer(first, "We have received your request and will respond soon.", at(1));
    expect(listCases(ctx, { personId: p.id })).toMatchObject([
      { company: "Data 1", kind: "marketing", state: "received", outcome: null, complaintReady: false },
    ]);
    await w.answer(first, "You have been opted out.", at(5));
    const c = getCase(ctx, theCase().id);
    expect(c).toMatchObject({ outcome: "opted_out", companies: ["Data 1"], address: "privacy@data1-co.com" });
    expect(c.history.map((h) => [h.from, h.meaning, h.action])).toEqual([
      ["you", null, null],
      ["company", "received", "noted"],
      ["company", "suppressed", "closed"],
    ]);
    expect(() => getCase(ctx, "cas_nope")).toThrow("no request");
  });

  test("a complaint says only what happened, is a person's to read, and there's none without a law", async () => {
    const { w } = await written("CA");
    for (const d of [46, 61, 69]) await runLetters(ctx, at(d), w.deps);
    const { regulator, page, text } = complaintFor(owner, theCase().id);
    expect(regulator).toBe("the California Privacy Protection Agency");
    expect(page).toStartWith("https://cppa.ca.gov/");
    expect(text).toContain("On 2026-12-06 I asked Data 1");
    expect(text).toContain("I wrote again on 2027-01-21, 2027-02-05.");
    expect(text).toContain("I have no reply from them.");
    expect(text).not.toMatch(/swear|perjury|certify/i);
    expect(() => complaintFor({ ...ctx, actor: "claude-code" }, theCase().id)).toThrow("Only a person");
  });

  test("no complaint for a request in Arizona", async () => {
    const { w } = await written();
    for (const d of [31, 46, 60]) await runLetters(ctx, at(d), w.deps);
    expect(() => complaintFor(owner, theCase().id)).toThrow("no complaint");
  });

  test("a letter to send by hand, a person's own or with blanks", async () => {
    const { p } = await written();
    const own = letterFor(owner, p.id, "co-ca-1");
    expect(own).toMatchObject({ to: "privacy@data1-co.com", subject: expect.stringContaining(theCase().ref) });
    expect(own.text).toContain("jane@example.com");
    expect(() => letterFor({ ...ctx, actor: "claude-code" }, p.id, "co-ca-1")).toThrow("Only a person");
    expect(blankLetter("CA").text).toContain("California Consumer Privacy Act");
    expect(blankLetter("AZ").text).toContain("your own privacy and opt-out policy");
    expect(blankLetter("AZ").text).toContain("[your full name]");
  });

  test("the company list is there before it's switched on, and says who is left out", () => {
    const before = companyListState(ctx);
    expect(before.total).toBeGreaterThan(700);
    expect(before.asked).toBeLessThan(before.total);
    setAutopilot(owner, true);
    syncCompanies(ctx);
    expect(companyListState(ctx)).toEqual(before);
    const one = listCompanies(ctx).find((c) => c.by === "letter" && !c.skipped)!;
    setCompanyChoice(owner, { skip: [one.slug] });
    expect(listCompanies(ctx).find((c) => c.slug === one.slug)!.skipped).toBe(true);
  });

  test("words a person taught are read that way from the next reply on", async () => {
    const { w, first } = await written();
    const odd = "Your ticket was sent to the great shredder in the sky.";
    await w.answer(first, odd, at(1));
    expect(theCase().state).not.toBe("closed");
    teachReply(owner, { meaning: "done", phrase: "sent to the great shredder" });
    await w.answer(first, odd, at(2));
    expect(theCase()).toMatchObject({ state: "closed", outcome: "deleted" });
    expect(() => teachReply({ ...ctx, actor: "claude-code" }, { meaning: "done", phrase: "a b c d" })).toThrow();
    forgetReply(owner, taughtRules(ctx)[0]!.phrase);
    expect(taughtRules(ctx)).toEqual([]);
  });
});

test("nothing personal is kept in the open", async () => {
  await written();
  const dump = JSON.stringify([
    cases(),
    ctx.db.select().from(removalRequest).all(),
    ctx.db.select().from(mailMessage).all(),
  ]);
  for (const v of ["Jane", "jane", "Tempe"]) expect(dump).not.toContain(v);
});
