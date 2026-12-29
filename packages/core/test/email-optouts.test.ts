import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { type Context, initialize, openContext } from "../src/context";
import { listing, removalRequest, task } from "../src/db/schema";
import { type OutgoingMail, sendEmailOptOuts } from "../src/email-optouts";
import { nextJob, type OptOutJob, queueHumanSteps, reportJob, type ScanJob } from "../src/jobs";
import { firstLetter } from "../src/letter-text";
import { addPerson, getMailbox, setMailbox, setOptOutEmail } from "../src/people";
import { status } from "../src/status";
import { listTasks } from "../src/tasks";
import { quietMonitoring, tempPaths } from "./helpers";

const source = "sources:\n  - title: test\n    url: https://example.org\n";
const MAILCO = `
slug: mailco
name: MailCo
domain: mailco.com
category: marketing
tier: 1
opt_out:
  method: email
  email: privacy@mailco.com
  needs: [name, city]
recheck_days: 90
${source}`;
const FORMCO = `
slug: formco
name: FormCo
domain: formco.com
category: people_search
tier: 1
search:
  url: https://formco.com/name/{name_slug}
  by: [name]
opt_out:
  method: form
  url: https://formco.com/optout
  email: privacy@formco.com
  needs: [listing_url, optout_email]
recheck_days: 30
turnaround_days: 3
${source}`;

let paths: ReturnType<typeof tempPaths>;
let catalogDir: string;
let ctx: Context;
const day = (n: number) => new Date(Date.UTC(2026, 11, 6 + n, 12));
const SEND = { host: "smtp.example.com", port: 465, secure: true };

function catalog(files: Record<string, string>) {
  for (const f of readdirSync(catalogDir)) rmSync(join(catalogDir, f));
  for (const [slug, text] of Object.entries(files)) writeFileSync(join(catalogDir, `${slug}.yaml`), text);
}

beforeEach(async () => {
  paths = tempPaths();
  catalogDir = mkdtempSync(join(tmpdir(), "pd-brokers-"));
  process.env.PD_BROKERS_DIR = catalogDir;
  catalog({ mailco: MAILCO });
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "pd-scheduler");
});

afterEach(() => {
  paths.cleanup();
  rmSync(catalogDir, { recursive: true, force: true });
  delete process.env.PD_BROKERS_DIR;
});

function jane(sends = true, jurisdiction = "AZ") {
  const p = addPerson(ctx, {
    displayName: "Jane",
    jurisdiction,
    consent: true,
    identifiers: [
      { kind: "name", value: "Jane Q Doe" },
      { kind: "city", value: "Tempe, AZ" },
      { kind: "phone", value: "6025550100" },
    ],
  });
  setOptOutEmail(ctx, p.id, "jane.optout@example.com");
  setMailbox(ctx, p.id, {
    host: "imap.example.com",
    port: 993,
    user: "jane",
    password: "pw",
    secure: true,
    send: sends ? SEND : null,
  });
  quietMonitoring(ctx, p.id);
  return p;
}

/** A sender that keeps what it was asked to send. */
function outbox(fail = false) {
  const sent: OutgoingMail[] = [];
  const send = async (_box: unknown, mail: OutgoingMail) => {
    if (fail) throw new Error("535 bad login for jane");
    sent.push(mail);
  };
  return { sent, send };
}

const requests = () => ctx.db.select().from(removalRequest).all();

describe("email opt-outs", () => {
  test("a site that takes email gets a letter from the person's inbox with only what it needs", async () => {
    jane();
    const box = outbox();
    const before = status(ctx).lastChange;
    expect(await sendEmailOptOuts(ctx, day(0), box.send)).toEqual({ sent: 1, failed: 0 });
    // An open dashboard sees something changed and refreshes.
    expect(status(ctx).lastChange).not.toBe(before);
    const [mail] = box.sent;
    expect(mail).toMatchObject({ from: "jane.optout@example.com", to: "privacy@mailco.com" });
    expect(mail!.text).toContain("Jane Q Doe");
    expect(mail!.text).toContain("Tempe, AZ");
    expect(mail!.text).not.toContain("6025550100");
    expect(mail!.text).not.toContain("Act (");
    expect(mail!.text).toContain("your own privacy and opt-out policy"); // Arizona: no law to cite
    expect(requests()).toMatchObject([{ brokerSlug: "mailco", method: "email", result: "submitted" }]);
    // Filed: nothing more to send, and nobody is asked to do it by hand.
    expect(await sendEmailOptOuts(ctx, day(1), box.send)).toEqual({ sent: 0, failed: 0 });
    queueHumanSteps(ctx, day(1));
    expect(listTasks(ctx)).toHaveLength(0);
  });

  test("a resident of a state with a privacy law cites it", () => {
    const letter = firstLetter({
      company: "MailCo",
      fields: { name: "Jane Q Doe" },
      legal: { law: "CCPA", reason: "I'm a California resident." },
    });
    expect(letter.text).toContain("I'm a California resident.");
    // A subject line shows on lock screens and in ticket lists, so it holds no name.
    expect(letter.subject).not.toContain("Jane");
  });

  test("a company's name that ends in a full stop doesn't get a second one", () => {
    const letterTo = (company: string) => firstLetter({ company, fields: { name: "Jane Q Doe" } }).text;
    expect(letterTo("Acme Data, Inc.")).toContain("Acme Data, Inc.\n");
    expect(letterTo("Acme Data, Inc.")).not.toContain("Inc..");
    expect(letterTo("Acme Data")).toContain("Acme Data.\n");
  });

  test("without sending turned on, the person gets a task instead", async () => {
    jane(false);
    expect(await sendEmailOptOuts(ctx, day(0), outbox().send)).toEqual({ sent: 0, failed: 0 });
    queueHumanSteps(ctx, day(0));
    expect(listTasks(ctx).map((t) => t.kind)).toEqual(["manual"]);
  });

  test("once sending is turned on, the app sends an email it had handed to the person, and their task closes", async () => {
    const p = jane(false);
    queueHumanSteps(ctx, day(0));
    expect(listTasks(ctx).map((t) => t.kind)).toEqual(["manual"]);

    setMailbox(ctx, p.id, { ...getMailbox(ctx, p.id)!, password: "pw", send: SEND });
    const box = outbox();
    expect(await sendEmailOptOuts(ctx, day(1), box.send)).toEqual({ sent: 1, failed: 0 });
    expect(box.sent[0]).toMatchObject({ to: "privacy@mailco.com" });
    const handed = ctx.db.select().from(task).where(eq(task.kind, "manual")).get()!;
    expect(handed.decision).toBe("emailed");
    queueHumanSteps(ctx, day(1));
    expect(listTasks(ctx)).toHaveLength(0);
    expect(await sendEmailOptOuts(ctx, day(2), box.send)).toEqual({ sent: 0, failed: 0 });
  });

  test("a failed send is tried again a day later; after three, it's the person's task", async () => {
    jane();
    expect(await sendEmailOptOuts(ctx, day(0), outbox(true).send)).toEqual({ sent: 0, failed: 1 });
    expect(requests()[0]!.result).toBe("error");
    expect(await sendEmailOptOuts(ctx, new Date(day(0).getTime() + 3_600_000), outbox().send)).toEqual({
      sent: 0,
      failed: 0,
    });
    expect(await sendEmailOptOuts(ctx, day(2), outbox(true).send)).toEqual({ sent: 0, failed: 1 });
    expect(await sendEmailOptOuts(ctx, day(4), outbox(true).send)).toEqual({ sent: 0, failed: 1 });
    expect(await sendEmailOptOuts(ctx, day(6), outbox().send)).toEqual({ sent: 0, failed: 0 });
    queueHumanSteps(ctx, day(6));
    expect(listTasks(ctx).map((t) => t.kind)).toEqual(["manual"]);
    // Handed to the person after failing: the app doesn't send it again behind their back.
    expect(await sendEmailOptOuts(ctx, day(8), outbox().send)).toEqual({ sent: 0, failed: 0 });
    queueHumanSteps(ctx, day(8));
    expect(listTasks(ctx).map((t) => t.kind)).toEqual(["manual"]);
  });

  test("a site that needs something not on file isn't written to", async () => {
    catalog({ mailco: MAILCO.replace("needs: [name, city]", "needs: [name, address]") });
    jane();
    expect(await sendEmailOptOuts(ctx, day(0), outbox().send)).toEqual({ sent: 0, failed: 0 });
  });

  test("a form the site blocked is written to instead, and the person's task for it closes", async () => {
    catalog({ formco: FORMCO });
    jane();
    const s = nextJob(ctx, { kind: "scan" }, day(0)).job as ScanJob;
    const url = "https://formco.com/p/jane-q-doe-1";
    const found = reportJob(
      ctx,
      s.id,
      { result: "found", listings: [{ url, matched: ["name", "age"], confidence: 90 }] },
      day(0),
    ) as { listings: { id: string }[] };
    const listingId = found.listings[0]!.id;
    const o = nextJob(ctx, { kind: "optout" }, day(0)).job as OptOutJob;
    reportJob(ctx, o.id, { result: "blocked", botCheck: { vendor: "cloudflare", kind: "blocked_page" } }, day(0));
    expect(listTasks(ctx).map((t) => t.kind)).toEqual(["captcha"]);

    // The first try fails; a day later it goes.
    expect(await sendEmailOptOuts(ctx, day(1), outbox(true).send)).toEqual({ sent: 0, failed: 1 });
    expect(listTasks(ctx).map((t) => t.kind)).toEqual(["captcha"]);
    const box = outbox();
    expect(await sendEmailOptOuts(ctx, day(2), box.send)).toEqual({ sent: 1, failed: 0 });
    expect(box.sent[0]!.to).toBe("privacy@formco.com");
    expect(box.sent[0]!.text).toContain(url);
    expect(ctx.db.select().from(listing).where(eq(listing.id, listingId)).get()!.status).toBe("submitted");
    expect(ctx.db.select().from(task).get()!.decision).toBe("emailed");
    expect(await sendEmailOptOuts(ctx, day(3), box.send)).toEqual({ sent: 0, failed: 0 });
  });

  test("written to instead of a form that confirms by email, it doesn't wait for a link", async () => {
    catalog({ formco: FORMCO.replace("  needs: [listing_url", "  needs_email_confirm: true\n  needs: [listing_url") });
    jane();
    const s = nextJob(ctx, { kind: "scan" }, day(0)).job as ScanJob;
    reportJob(
      ctx,
      s.id,
      { result: "found", listings: [{ url: "https://formco.com/p/1", matched: ["name"], confidence: 90 }] },
      day(0),
    );
    const o = nextJob(ctx, { kind: "optout" }, day(0)).job as OptOutJob;
    reportJob(ctx, o.id, { result: "blocked", botCheck: { vendor: "cloudflare", kind: "blocked_page" } }, day(0));
    await sendEmailOptOuts(ctx, day(1), outbox().send);
    expect(requests().find((r) => r.method === "email")).toMatchObject({ result: "submitted" });
  });
});

describe("the sending server", () => {
  test("saving the inbox without it keeps it; a new sending server needs the password again", () => {
    const p = jane();
    setMailbox(ctx, p.id, { host: "imap.example.com", port: 993, user: "jane", secure: true });
    expect(getMailbox(ctx, p.id)!.send).toEqual(SEND);
    // A different inbox saved without it (as from the CLI) starts with sending off: the new
    // password never goes to the old inbox's sending server.
    setMailbox(ctx, p.id, { host: "imap.other.example", port: 993, user: "jane2", password: "pw2", secure: true });
    expect(getMailbox(ctx, p.id)!.send).toBeNull();
    setMailbox(ctx, p.id, {
      host: "imap.example.com",
      port: 993,
      user: "jane",
      password: "pw",
      secure: true,
      send: SEND,
    });
    expect(() =>
      setMailbox(ctx, p.id, {
        host: "imap.example.com",
        port: 993,
        user: "jane",
        secure: true,
        send: { ...SEND, host: "smtp.elsewhere.example" },
      }),
    ).toThrow("password");
    setMailbox(ctx, p.id, { host: "imap.example.com", port: 993, user: "jane", secure: true, send: null });
    expect(getMailbox(ctx, p.id)!.send).toBeNull();
  });
});
