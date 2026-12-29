import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncCatalogIfChanged } from "../src/catalog/sync";
import { type Context, initialize, openContext } from "../src/context";
import { mailMessage } from "../src/db/schema";
import { type OutgoingMail, replyToThread, sendEmailOptOuts } from "../src/email-optouts";
import {
  getMailThread,
  lastMailCheck,
  listMailThreads,
  mailboxes,
  mailThreadKeys,
  markThread,
  plainText,
  unreadMail,
} from "../src/email-threads";
import { checkMail, type InboxMessage } from "../src/jobs";
import { addPerson, removePerson, setMailbox, setOptOutEmail } from "../src/people";
import { quietMonitoring, tempPaths } from "./helpers";

const MAILCO = `
slug: mailco
name: MailCo
domain: mailco.com
category: marketing
tier: 1
opt_out:
  method: email
  email: privacy@mailco-privacy.com
  needs: [name, city]
recheck_days: 90
sources:
  - title: test
    url: https://example.org
`;

let paths: ReturnType<typeof tempPaths>;
let catalogDir: string;
let ctx: Context;
const day = (n: number) => new Date(Date.UTC(2026, 11, 6 + n, 12));

beforeEach(async () => {
  paths = tempPaths();
  catalogDir = mkdtempSync(join(tmpdir(), "pd-brokers-"));
  writeFileSync(join(catalogDir, "mailco.yaml"), MAILCO);
  process.env.PD_BROKERS_DIR = catalogDir;
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "dashboard");
});

afterEach(() => {
  paths.cleanup();
  rmSync(catalogDir, { recursive: true, force: true });
  delete process.env.PD_BROKERS_DIR;
});

function jane(sends = true) {
  const p = addPerson(ctx, {
    displayName: "Jane",
    jurisdiction: "AZ",
    consent: true,
    identifiers: [
      { kind: "name", value: "Jane Q Doe" },
      { kind: "city", value: "Tempe, AZ" },
    ],
  });
  setOptOutEmail(ctx, p.id, "jane.optout@example.com");
  setMailbox(ctx, p.id, {
    host: "imap.gmail.com",
    port: 993,
    user: "jane",
    password: "pw",
    secure: true,
    send: sends ? { host: "smtp.gmail.com", port: 465, secure: true } : null,
  });
  quietMonitoring(ctx, p.id);
  syncCatalogIfChanged(ctx);
  return p;
}

function outbox() {
  const sent: OutgoingMail[] = [];
  return { sent, send: async (_box: unknown, mail: OutgoingMail) => void sent.push(mail) };
}

let n = 0;
const inbound = (over: Partial<InboxMessage> = {}): InboxMessage => ({
  id: `<${++n}@mailco.com>`,
  from: "privacy@mailco.com",
  to: ["jane.optout@example.com"],
  folder: "inbox",
  date: day(1),
  subject: "Re: Opt-out and deletion request",
  text: "We need your full name, Jane Q Doe, to finish.",
  dkimPass: ["mailco.com"],
  ...over,
});

describe("email threads", () => {
  test("the opt-out email and the site's answer make one thread, blanked until shown", async () => {
    const p = jane();
    const box = outbox();
    await sendEmailOptOuts(ctx, day(0), box.send);
    const sent = box.sent[0]!;
    expect(sent.messageId).toMatch(/^<.+@example\.com>$/);

    const r = await checkMail(ctx, day(1), async () => [
      inbound({ inReplyTo: sent.messageId }),
      inbound({ from: "friend@gmail.com", subject: "Lunch?", dkimPass: ["gmail.com"] }),
    ]);
    expect(r).toMatchObject({ checked: 1, kept: 1 });
    expect(lastMailCheck(ctx, p.id)).toMatchObject({ ok: true });

    const [t] = listMailThreads(ctx);
    expect(t).toMatchObject({ personId: p.id, broker: "mailco", count: 2, unread: 1, lastFrom: "received" });
    expect(t!.snippet).not.toContain("Jane");
    expect(unreadMail(ctx)).toBe(1);
    expect(mailThreadKeys(ctx)).toEqual([{ personId: p.id, broker: "mailco" }]);

    const blank = getMailThread(ctx, p.id, "mailco");
    expect(unreadMail(ctx)).toBe(1); // reading changes nothing
    markThread(ctx, p.id, "mailco", true, day(2));
    expect(blank.messages.map((m) => m.direction)).toEqual(["sent", "received"]);
    expect(blank.messages[0]!.body).not.toContain("Jane Q Doe");
    expect(blank.messages[0]!.from).not.toContain("jane.optout");
    expect(blank.messages[1]!.signed).toBe(true);
    expect(unreadMail(ctx)).toBe(0);

    const full = getMailThread(ctx, p.id, "mailco", { reveal: true });
    expect(full.messages[0]!.body).toContain("Jane Q Doe");
    expect(full.messages[0]!.to).toBe("privacy@mailco-privacy.com");

    markThread(ctx, p.id, "mailco", false);
    expect(unreadMail(ctx)).toBe(1);
  });

  test("an email read twice is kept once; mail from the opt-out address's domain counts", async () => {
    const p = jane(false);
    const one = inbound({ from: "noreply@mailco-privacy.com", dkimPass: [] });
    await checkMail(ctx, day(1), async () => [one]);
    await checkMail(ctx, day(2), async () => [one]);
    const [t] = listMailThreads(ctx, { personId: p.id });
    expect(t!.count).toBe(1);
    expect(getMailThread(ctx, p.id, "mailco").messages[0]!.signed).toBe(false);
  });

  test("a reply goes to whoever wrote last, threaded, and is kept", async () => {
    const p = jane();
    const box = outbox();
    await sendEmailOptOuts(ctx, day(0), box.send);
    const answer = inbound({ from: "agent@mailco.com", inReplyTo: box.sent[0]!.messageId });
    await checkMail(ctx, day(1), async () => [answer]);
    await replyToThread(ctx, p.id, "mailco", "  My city is Tempe.  ", day(2), box.send);
    const reply = box.sent[1]!;
    expect(reply).toMatchObject({
      from: "jane.optout@example.com",
      to: "agent@mailco.com",
      subject: "Re: Opt-out and deletion request",
      text: "My city is Tempe.",
      inReplyTo: answer.id,
    });
    expect(reply.references).toEqual([box.sent[0]!.messageId, answer.id]);
    expect(getMailThread(ctx, p.id, "mailco").messages).toHaveLength(3);
    // A help desk answering on another domain still lands in the thread, by In-Reply-To.
    await checkMail(ctx, day(3), async () => [
      inbound({ from: "help@desk.example", dkimPass: ["desk.example"], references: [reply.messageId] }),
    ]);
    expect(getMailThread(ctx, p.id, "mailco").messages).toHaveLength(4);
  });

  test("a forged email can't pull more mail into a thread or pick where the reply goes", async () => {
    const p = jane();
    const box = outbox();
    await sendEmailOptOuts(ctx, day(0), box.send);
    const spoof = inbound({ id: "<x@evil.example>", dkimPass: [] }); // claims mailco, unsigned
    const follow = inbound({ from: "attacker@evil.example", dkimPass: ["evil.example"], inReplyTo: spoof.id });
    await checkMail(ctx, day(1), async () => [spoof, follow]);
    const t = getMailThread(ctx, p.id, "mailco", { reveal: true });
    expect(t.messages.map((m) => m.from)).toEqual(["jane.optout@example.com", "privacy@mailco.com"]);
    expect(t.replyTo).toBe("privacy@mailco-privacy.com");
    await replyToThread(ctx, p.id, "mailco", "Any news?", day(2), box.send);
    expect(box.sent[1]!.to).toBe("privacy@mailco-privacy.com");
  });

  test("mail signed by the opt-out address's domain is the site's own", async () => {
    const p = jane(false);
    await checkMail(ctx, day(1), async () => [
      inbound({ from: "noreply@mailco-privacy.com", dkimPass: ["mailco-privacy.com"] }),
    ]);
    expect(getMailThread(ctx, p.id, "mailco").messages[0]!.signed).toBe(true);
  });

  test("a site that leaves the catalog keeps its email, and sync still works", async () => {
    const p = jane(false);
    await checkMail(ctx, day(1), async () => [inbound()]);
    rmSync(join(catalogDir, "mailco.yaml"));
    writeFileSync(join(catalogDir, "otherco.yaml"), MAILCO.replaceAll("mailco", "otherco"));
    expect(() => syncCatalogIfChanged(ctx)).not.toThrow();
    expect(getMailThread(ctx, p.id, "mailco").messages).toHaveLength(1);
  });

  test("replies need sending on, and say nothing about why a send failed", async () => {
    const p = jane(false);
    await checkMail(ctx, day(1), async () => [inbound()]);
    await expect(replyToThread(ctx, p.id, "mailco", "hi", day(2), outbox().send)).rejects.toThrow("Sending is off");
    setMailbox(ctx, p.id, {
      host: "imap.gmail.com",
      port: 993,
      user: "jane",
      password: "pw",
      secure: true,
      send: { host: "smtp.gmail.com", port: 465, secure: true },
    });
    const failing = async () => {
      throw new Error("535 bad login for jane.optout@example.com");
    };
    const err = await replyToThread(ctx, p.id, "mailco", "hi", day(2), failing).catch((e: Error) => e);
    expect((err as Error).message).not.toContain("jane");
    await expect(replyToThread(ctx, p.id, "mailco", "   ", day(2), outbox().send)).rejects.toThrow("Write something");
    expect(getMailThread(ctx, p.id, "mailco").messages).toHaveLength(1);
  });

  test("inbox state shows no addresses, and a failed check is remembered", async () => {
    const p = jane();
    await checkMail(ctx, day(1), async () => {
      throw new Error("no");
    });
    const [m] = mailboxes(ctx);
    expect(m).toMatchObject({ personId: p.id, connected: true, host: "imap.gmail.com", sending: true });
    expect(m!.lastCheck).toMatchObject({ ok: false, okAt: null });
    expect(JSON.stringify(m)).not.toContain("jane");
  });

  test("the first check looks back a month, later ones from the last good one", async () => {
    jane();
    const since: Date[] = [];
    const fetch = async (_b: unknown, s: Date) => {
      since.push(s);
      return [];
    };
    await checkMail(ctx, day(10), fetch);
    await checkMail(ctx, day(11), fetch);
    expect(day(10).getTime() - since[0]!.getTime()).toBeGreaterThan(29 * 86_400_000);
    expect(day(11).getTime() - since[1]!.getTime()).toBeLessThan(26 * 3_600_000);
  });

  test("HTML-only mail is shown as text, never markup", () => {
    expect(plainText({ html: "<p>Hi&nbsp;there</p><script>x()</script><a href='https://x'>Confirm</a>" })).toBe(
      "Hi there\nConfirm",
    );
  });

  test("removing a person removes their email", async () => {
    const p = jane();
    await checkMail(ctx, day(1), async () => [inbound()]);
    removePerson(ctx, p.id);
    expect(ctx.db.select().from(mailMessage).all()).toHaveLength(0);
  });
});
