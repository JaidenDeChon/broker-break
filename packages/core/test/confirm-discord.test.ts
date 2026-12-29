import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { type Context, initialize, openContext } from "../src/context";
import { listing, message } from "../src/db/schema";
import { type DiscordApi, type DiscordMessage, setDiscordSetup, snowflakeAt, syncDiscord } from "../src/discord";
import {
  type ConfirmJob,
  checkMail,
  extractConfirmLinks,
  type InboxMessage,
  nextJob,
  type OptOutJob,
  queueHumanSteps,
  reportJob,
  type ScanJob,
} from "../src/jobs";
import { dkimPassDomains } from "../src/mail-signatures";
import { listMessages, parseReply, resendTaskMessage } from "../src/messaging";
import { addPerson, setMailbox, setOptOutEmail } from "../src/people";
import { listTasks } from "../src/tasks";
import { quietMonitoring, tempPaths } from "./helpers";

const SPOKEO = `
slug: confirmco
name: ConfirmCo
domain: confirmco.com
category: people_search
tier: 1
search:
  url: https://confirmco.com/name/{name_slug}
  by: [name]
opt_out:
  method: form
  url: https://confirmco.com/optout
  needs: [listing_url, optout_email]
  needs_email_confirm: true
recheck_days: 30
turnaround_days: 3
sources:
  - title: test
    url: https://example.org
`;

let paths: ReturnType<typeof tempPaths>;
let catalogDir: string;
let ctx: Context;
const day = (n: number) => new Date(Date.UTC(2026, 11, 6 + n, 12));
const hours = (n: number) => new Date(day(0).getTime() + n * 3_600_000);

beforeEach(async () => {
  paths = tempPaths();
  catalogDir = mkdtempSync(join(tmpdir(), "pd-brokers-"));
  writeFileSync(join(catalogDir, "confirmco.yaml"), SPOKEO);
  process.env.PD_BROKERS_DIR = catalogDir;
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "claude-code");
});

afterEach(() => {
  paths.cleanup();
  rmSync(catalogDir, { recursive: true, force: true });
  delete process.env.PD_BROKERS_DIR;
});

/** Jane, with a listing on confirmco whose opt-out is waiting for its email. */
function awaiting(mailbox = true) {
  const p = addPerson(ctx, {
    displayName: "Jane",
    jurisdiction: "AZ",
    consent: true,
    identifiers: [{ kind: "name", value: "Jane Q Doe" }],
  });
  setOptOutEmail(ctx, p.id, "jane.optout@example.com");
  quietMonitoring(ctx, p.id);
  if (mailbox) {
    setMailbox(ctx, p.id, { host: "imap.example.com", port: 993, user: "jane", password: "pw", secure: true });
  }
  const s = nextJob(ctx, { kind: "scan" }, day(0)).job as ScanJob;
  const found = reportJob(
    ctx,
    s.id,
    { result: "found", listings: [{ url: "https://confirmco.com/p/1", matched: ["name", "age"], confidence: 90 }] },
    day(0),
  ) as { listings: { id: string }[] };
  const o = nextJob(ctx, { kind: "optout" }, day(0)).job as OptOutJob;
  reportJob(ctx, o.id, { result: "awaiting_confirmation" }, day(0));
  return { person: p, listingId: found.listings[0]!.id };
}

let emailN = 0;
const email = (over: Partial<InboxMessage> = {}): InboxMessage => ({
  id: `<${++emailN}@mail.confirmco.com>`,
  dkimPass: ["mail.confirmco.com"],
  from: "privacy@mail.confirmco.com",
  to: ["jane.optout@example.com"],
  folder: "inbox",
  date: hours(1),
  subject: "Confirm your request",
  html: '<a href="https://confirmco.com/help">Help</a> <a href="https://www.confirmco.com/optout/confirm?t=abc&amp;x=1">Confirm</a> <a href="https://evil.example/confirm">x</a>',
  ...over,
});

describe("confirmation links", () => {
  test("only https links on the broker's domain, confirm-ish ones first", () => {
    expect(extractConfirmLinks(email(), "confirmco.com")).toEqual([
      "https://www.confirmco.com/optout/confirm?t=abc&x=1",
    ]);
    expect(
      extractConfirmLinks({ text: "Go to http://confirmco.com/confirm or https://evil.example" }, "confirmco.com"),
    ).toEqual([]);
  });

  test("a link that opens a second form hands the confirm job that form's fields, and nothing more", async () => {
    writeFileSync(
      join(catalogDir, "confirmco.yaml"),
      SPOKEO.replace("needs: [listing_url, optout_email]", "needs: [listing_url, name, optout_email]").replace(
        "needs_email_confirm: true",
        "needs_email_confirm: true\n  confirm_form: true",
      ),
    );
    awaiting();
    await checkMail(ctx, hours(2), async () => [email()]);
    const job = nextJob(ctx, { kind: "confirm" }, hours(2)).job as ConfirmJob;
    expect(job.fields).toEqual({ name: "Jane Q Doe", optout_email: "jane.optout@example.com" });
  });

  test("a plain confirmation link comes without fields", async () => {
    awaiting();
    await checkMail(ctx, hours(2), async () => [email()]);
    expect((nextJob(ctx, { kind: "confirm" }, hours(2)).job as ConfirmJob).fields).toBeUndefined();
  });

  test("a link from the opt-out inbox becomes a confirm job; confirmed schedules the recheck", async () => {
    const { listingId } = awaiting();
    expect(listTasks(ctx)).toHaveLength(0); // a mailbox is set, so no task yet
    const r = await checkMail(ctx, hours(2), async () => [
      email({ from: "someone@else.com" }),
      email({ date: hours(-5) }), // before the request
      email(),
    ]);
    expect(r).toEqual({ checked: 1, linksFound: 1, kept: 2, failed: [] });
    const job = nextJob(ctx, { kind: "confirm" }, hours(2)).job as ConfirmJob;
    expect(job.link).toBe("https://www.confirmco.com/optout/confirm?t=abc&x=1");
    expect(job.playbook).toBe("agents/skills/confirm-email.md");
    expect(nextJob(ctx, { kind: "confirm" }, hours(2)).job).toBeNull(); // leased
    reportJob(ctx, job.id, { result: "confirmed" }, hours(3));
    expect(ctx.db.select().from(listing).where(eq(listing.id, listingId)).get()!.status).toBe("submitted");
    expect(nextJob(ctx, { kind: "recheck" }, day(4)).job).not.toBeNull();
    // Checking again doesn't find the same link twice.
    expect((await checkMail(ctx, hours(4), async () => [email()])).linksFound).toBe(0);
  });

  test("an expired lease is handed out again and the old job can't report", async () => {
    awaiting();
    await checkMail(ctx, hours(2), async () => [email()]);
    const a = nextJob(ctx, { kind: "confirm" }, hours(2)).job as ConfirmJob;
    const b = nextJob(ctx, { kind: "confirm" }, hours(5)).job as ConfirmJob;
    expect(b.id).not.toBe(a.id);
    expect(() => reportJob(ctx, a.id, { result: "confirmed" }, hours(5))).toThrow("expired");
    reportJob(ctx, b.id, { result: "expired" }, hours(5));
    expect(listTasks(ctx).map((t) => t.kind)).toEqual(["manual"]);
  });

  test("no email within two days, or no mailbox, asks the person to click", async () => {
    awaiting();
    await checkMail(ctx, hours(2), async () => []);
    queueHumanSteps(ctx, hours(47));
    expect(listTasks(ctx)).toHaveLength(0);
    queueHumanSteps(ctx, hours(49));
    queueHumanSteps(ctx, hours(50));
    expect(listTasks(ctx).map((t) => t.kind)).toEqual(["manual"]);
  });

  test("a mailbox that fails is reported by person id only", async () => {
    const { person } = awaiting();
    const r = await checkMail(ctx, hours(2), async () => {
      throw new Error("login failed for jane");
    });
    expect(r.failed).toEqual([person.id]);
  });
});

describe("confirmation review fixes", () => {
  test("links: redirects, footer links and tracking words", () => {
    expect(
      extractConfirmLinks(
        { html: '<a href="https://confirmco.com/r?url=https://evil.example/x">Confirm</a>' },
        "confirmco.com",
      ),
    ).toEqual([]);
    expect(
      extractConfirmLinks({ html: '<a href="https://confirmco.com/privacy">Privacy policy</a>' }, "confirmco.com"),
    ).toEqual([]);
    expect(
      extractConfirmLinks(
        { html: '<a href="https://confirmco.com/c/9?utm_campaign=account">Yes, remove my listing</a>' },
        "confirmco.com",
      ),
    ).toEqual(["https://confirmco.com/c/9?utm_campaign=account"]);
  });

  test("unsigned or spoofed email is ignored", async () => {
    awaiting();
    const r = await checkMail(ctx, hours(2), async () => [
      email({ dkimPass: [] }),
      email({ dkimPass: ["evil.example"] }),
    ]);
    expect(r.linksFound).toBe(0);
    expect(
      dkimPassDomains(["mx.example.com; dkim=pass (2048-bit key) header.d=mail.confirmco.com header.s=s1; spf=pass"]),
    ).toEqual(["mail.confirmco.com"]);
  });

  test("a receipt before the confirmation email isn't taken as the link", async () => {
    awaiting();
    await checkMail(ctx, hours(2), async () => [
      email({ date: hours(1), html: '<a href="https://confirmco.com/privacy">Privacy</a>' }),
      email({ date: hours(1.5) }),
    ]);
    const job = nextJob(ctx, { kind: "confirm" }, hours(2)).job as ConfirmJob;
    expect(job.link).toContain("/optout/confirm");
  });

  test("one email never confirms two requests, across checks", async () => {
    const { person } = awaiting();
    // A second listing on the same broker, also waiting.
    const s = nextJob(ctx, { kind: "scan" }, day(31)).job as ScanJob;
    reportJob(
      ctx,
      s.id,
      { result: "found", listings: [{ url: "https://confirmco.com/p/2", matched: ["name", "age"], confidence: 90 }] },
      day(31),
    );
    const o = nextJob(ctx, { kind: "optout", personId: person.id }, day(31)).job as OptOutJob;
    reportJob(ctx, o.id, { result: "awaiting_confirmation" }, day(31));
    const first = email({ date: hours(1) });
    await checkMail(ctx, hours(2), async () => [first]);
    expect((await checkMail(ctx, day(31), async () => [first])).linksFound).toBe(0);
    expect((await checkMail(ctx, day(31), async () => [first, email({ date: day(31) })])).linksFound).toBe(1);
  });

  test("repeated errors on a link ask the person", async () => {
    awaiting();
    await checkMail(ctx, hours(2), async () => [email()]);
    for (let i = 0; i < 3; i++) {
      const when = new Date(hours(2).getTime() + i * 25 * 3_600_000);
      const job = nextJob(ctx, { kind: "confirm" }, when).job as ConfirmJob;
      reportJob(ctx, job.id, { result: "error" }, when);
    }
    expect(listTasks(ctx).map((t) => t.kind)).toEqual(["manual"]);
    expect(nextJob(ctx, { kind: "confirm" }, day(10)).job).toBeNull();
  });
});

describe("discord", () => {
  function fakeDiscord(opts: { reactFails?: boolean } = {}) {
    const sent: { id: string; content: string; replyTo?: string }[] = [];
    const reactions: string[] = [];
    const channel: DiscordMessage[] = [];
    // Ids grow with time, like Discord's; these are all after the passes below start.
    let n = BigInt(snowflakeAt(day(1)));
    const nextId = () => String(++n);
    const api: DiscordApi = {
      send: async (_c, content, replyTo) => {
        const id = nextId();
        sent.push({ id, content, replyTo });
        channel.push({ id, content, author: { id: "1", bot: true } });
        return { id };
      },
      messagesAfter: async (_c, after) => channel.filter((m) => !after || BigInt(m.id) > BigInt(after)),
      react: async (_c, id, emoji) => {
        if (opts.reactFails) throw new Error("403");
        reactions.push(`${id}:${emoji}`);
      },
    };
    const say = (content: string, user: string, replyTo?: string) =>
      channel.push({
        id: nextId(),
        content,
        author: { id: user },
        ...(replyTo ? { message_reference: { message_id: replyTo } } : {}),
      });
    return { api, sent, reactions, say };
  }

  test("parses everyday answers", () => {
    expect(parseReply("Yes!", ["yes", "no"])).toBe("yes");
    expect(parseReply("not me", ["match", "not_match"])).toBe("not_match");
    expect(parseReply("That’s me", ["match", "not_match"])).toBe("match");
    expect(parseReply("done", ["yes", "no"])).toBeNull();
    expect(parseReply("yes please send everything", ["yes", "no"])).toBeNull();
    // A notice only takes "ok"; everyday acknowledgements close it.
    for (const word of ["ok", "OK!", "yes", "done", "got it", "thanks"]) expect(parseReply(word, ["ok"])).toBe("ok");
    expect(parseReply("ok", ["yes", "no"])).toBe("yes");
    expect(parseReply("Not listed", ["found", "not_listed", "skip"])).toBe("not_listed");
    expect(parseReply("not there", ["removed", "still_listed"])).toBe("removed");
  });

  test("posts each task once and finishes it from an allowed reply, on a fresh channel", async () => {
    awaiting(false); // a "click the link" task
    const discord = { ...ctx, actor: "discord" };
    setDiscordSetup(discord, { channelId: "123456789", allowedUserIds: ["555555555"] });
    const fake = fakeDiscord({ reactFails: true });
    expect(await syncDiscord(discord, fake.api, hours(1))).toMatchObject({ posted: 1, answered: 0 });
    expect(fake.sent[0]!.content).toContain("**Jane** · confirmco");
    expect(fake.sent[0]!.content).not.toContain("jane.optout");
    expect(await syncDiscord(discord, fake.api, hours(1))).toMatchObject({ posted: 0 });

    const postId = fake.sent[0]!.id;
    fake.say("done", "666666666", postId); // not allowed
    fake.say("huh?", "555555555", postId);
    expect((await syncDiscord(discord, fake.api, hours(2))).ignored).toBe(1);
    const nudge = fake.sent.at(-1)!;
    expect(nudge.content).toContain("didn't catch");
    // Replying to the bot's nudge works too, and a failed reaction doesn't undo the answer.
    fake.say("Done", "555555555", nudge.id);
    const r = await syncDiscord(discord, fake.api, hours(3));
    expect(r).toMatchObject({ answered: 1, failed: 0 });
    expect(fake.sent.at(-1)!.content).not.toContain("didn't work");
    expect(listTasks(ctx)).toHaveLength(0);
    expect(await syncDiscord(discord, fake.api, hours(4))).toMatchObject({ answered: 0, failed: 0 });
    const replies = ctx.db
      .select()
      .from(message)
      .all()
      .filter((m) => m.replyTextSealed);
    expect(replies.length).toBe(2);
    expect(replies.some((m) => m.replyTextSealed!.includes("Done"))).toBe(false);
  });

  test("resending keeps the old message as history and posts the task again", async () => {
    awaiting(false);
    const discord = { ...ctx, actor: "discord" };
    setDiscordSetup(discord, { channelId: "123456789", allowedUserIds: ["555555555"] });
    const fake = fakeDiscord();
    await syncDiscord(discord, fake.api, hours(1));
    const [t] = listTasks(ctx);
    resendTaskMessage(ctx, t!.id);
    expect(await syncDiscord(discord, fake.api, hours(2))).toMatchObject({ posted: 1 });
    expect(listMessages(ctx).map((m) => m.superseded)).toEqual([false, true]);
  });

  test("setup needs real ids, and a person", () => {
    const cli = { ...ctx, actor: "cli" };
    expect(() => setDiscordSetup(cli, { channelId: "general", allowedUserIds: ["1"] })).toThrow("channel id");
    expect(() => setDiscordSetup(cli, { channelId: "123456789", allowedUserIds: [] })).toThrow("user id");
    // An agent can't point task messages somewhere else.
    expect(() => setDiscordSetup(ctx, { channelId: "123456789", allowedUserIds: ["555555555"] })).toThrow(
      "Only a person",
    );
  });
});
