import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncCatalogIfChanged } from "../src/catalog/sync";
import { type Context, initialize, openContext } from "../src/context";
import { event, settings } from "../src/db/schema";
import { type OutgoingMail, replyToThread } from "../src/email-optouts";
import { getMailThread, listMailThreads, mailboxes } from "../src/email-threads";
import { checkMail, type InboxMessage } from "../src/mail";
import { addressChoice, addressFor, companyOfAddress, letterRoute, setAddressChoice } from "../src/mail-aliases";
import { addPerson, setMailbox, setOptOutEmail } from "../src/people";
import { householdRedactor } from "../src/run-log";
import { tempPaths } from "./helpers";

const MAILCO = `
slug: mailco
name: MailCo
domain: mailco.com
category: marketing
tier: 1
opt_out: { method: email, email: privacy@mailco.com, needs: [name] }
recheck_days: 90
sources: [{ title: test, url: "https://example.org" }]
`;

let paths: ReturnType<typeof tempPaths>;
let catalogDir: string;
let ctx: Context;
let id: string;

beforeEach(async () => {
  paths = tempPaths();
  catalogDir = mkdtempSync(join(tmpdir(), "pd-brokers-"));
  writeFileSync(join(catalogDir, "mailco.yaml"), MAILCO);
  process.env.PD_BROKERS_DIR = catalogDir;
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "dashboard");
  id = addPerson(ctx, { displayName: "Jane", jurisdiction: "AZ", consent: true }).id;
  setOptOutEmail(ctx, id, "jane@example.com");
});
afterEach(() => {
  paths.cleanup();
  rmSync(catalogDir, { recursive: true, force: true });
  delete process.env.PD_BROKERS_DIR;
});

/** SimpleLogin, pretend: counts what it was asked. */
function simpleLogin(over: Record<string, [number, unknown]> = {}) {
  const asked: string[] = [];
  const fake = async (url: unknown, init?: RequestInit) => {
    const path = String(url).replace("https://app.simplelogin.io/api", "");
    asked.push(`${init?.method} ${path}`);
    expect(new Headers(init?.headers).get("Authentication")).toBe("sl-key");
    const answers: Record<string, [number, unknown]> = {
      "/v2/mailboxes": [200, { mailboxes: [{ email: "jane@example.com", default: true }] }],
      "/alias/random/new": [201, { id: 1, email: `word${asked.length - 1}@alias.example`, enabled: true }],
      "/aliases/1/contacts": [201, { reverse_alias_address: "reply+abc@alias.example" }],
      ...over,
    };
    const [status, answer] = answers[path]!;
    return new Response(JSON.stringify(answer), { status });
  };
  return { asked, fetch: fake as unknown as typeof fetch, autopilotOn: () => true };
}

describe("an address per company", () => {
  test("by default every company gets the opt-out address, and none is tied to one", async () => {
    expect(await addressFor(ctx, id, "mailco")).toBe("jane@example.com");
    expect(companyOfAddress(ctx, id, "jane@example.com")).toBeNull();
    expect(addressChoice(ctx, id)).toEqual({ mode: "same", domain: null, hasKey: false, made: 0, problem: null });
  });

  test("plus addresses are stable, fit, and stay each company's own", async () => {
    setAddressChoice(ctx, id, { mode: "plus" });
    const first = await addressFor(ctx, id, "mailco");
    expect(first).toBe("jane+co-mailco@example.com");
    expect(await addressFor(ctx, id, "mailco")).toBe(first);
    const long = ["a", "b"].map((end) => `${"very-long-".repeat(8)}${end}`);
    const [x, y] = await Promise.all(long.map((slug) => addressFor(ctx, id, slug)));
    expect(x).not.toBe(y!);
    for (const a of [x!, y!]) expect(a.split("@")[0]!.length).toBeLessThanOrEqual(64);
    expect(companyOfAddress(ctx, id, y!.toUpperCase())).toBe(long[1]!);
    expect(await letterRoute(ctx, id, "mailco", "privacy@mailco.com")).toEqual({
      from: "jane@example.com",
      to: "privacy@mailco.com",
      replyTo: first,
      address: first,
    });

    // A new opt-out address makes new ones; late replies to the old still find their company.
    setOptOutEmail(ctx, id, "jane+optout@example.org");
    expect(await addressFor(ctx, id, "mailco")).toBe("jane+optout-co-mailco@example.org");
    expect(companyOfAddress(ctx, id, first)).toBe("mailco");
  });

  test("a catch-all needs a domain of the person's own; addresses are kept sealed and blanked in logs", async () => {
    for (const domain of ["gmail.com", "not a domain", ""]) {
      expect(() => setAddressChoice(ctx, id, { mode: "catch_all", domain })).toThrow("domain");
    }
    setAddressChoice(ctx, id, { mode: "catch_all", domain: "@Jane-Doe.example" });
    expect(await addressFor(ctx, id, "mailco")).toBe("mailco@jane-doe.example");
    const stored = JSON.stringify([ctx.db.select().from(settings).all(), ctx.db.select().from(event).all()]);
    expect(stored).not.toContain("jane-doe");
    const shown = householdRedactor(ctx)("mailco wrote to mailco@jane-doe.example");
    expect(shown).toStartWith("mailco wrote to mailco@");
    expect(shown).not.toContain("jane-doe");
  });

  test("SimpleLogin makes one alias per company, only while switched on, and letters go through its relay", async () => {
    expect(() => setAddressChoice(ctx, id, { mode: "simplelogin" })).toThrow("API key");
    const choice = setAddressChoice(ctx, id, { mode: "simplelogin", apiKey: "sl-key" });
    expect(choice.hasKey).toBe(true);
    expect(JSON.stringify([choice, ctx.db.select().from(settings).all()])).not.toContain("sl-key");
    // Left out, the key stays.
    expect(setAddressChoice(ctx, id, { mode: "simplelogin" }).hasKey).toBe(true);

    const sl = simpleLogin();
    // Off is the default: nothing is asked.
    await expect(addressFor(ctx, id, "mailco", { fetch: sl.fetch })).rejects.toMatchObject({ code: "autopilot_off" });
    expect(sl.asked).toEqual([]);
    const both = await Promise.all([1, 2].map(() => addressFor(ctx, id, "mailco", sl)));
    expect(both).toEqual(["word1@alias.example", "word1@alias.example"]);
    expect(sl.asked).toEqual(["GET /v2/mailboxes", "POST /alias/random/new"]);
    expect(await letterRoute(ctx, id, "mailco", "privacy@mailco.com", sl)).toEqual({
      from: "jane@example.com",
      to: "reply+abc@alias.example",
      replyTo: "jane@example.com",
      address: "word1@alias.example",
    });
    expect(companyOfAddress(ctx, id, "word1@alias.example")).toBe("mailco");
    // Known already, it needs nobody.
    expect(await addressFor(ctx, id, "mailco")).toBe("word1@alias.example");
  });

  test("when SimpleLogin can't make one the letter waits, the reason shows, and it clears once it works", async () => {
    setAddressChoice(ctx, id, { mode: "simplelogin", apiKey: "sl-key" });
    const fails = async (over: Record<string, [number, unknown]>, code: string) => {
      const sl = simpleLogin(over);
      await expect(addressFor(ctx, id, "mailco", sl)).rejects.toMatchObject({ code });
      expect(addressChoice(ctx, id).problem?.code).toBe(code);
      return sl.asked;
    };
    await fails({ "/v2/mailboxes": [401, {}] }, "alias_key_refused");
    const other = { mailboxes: [{ email: "someone@example.org", default: true }] };
    // Checked before making one, so tries don't leave aliases behind.
    expect(await fails({ "/v2/mailboxes": [200, other] }, "alias_wrong_inbox")).toHaveLength(1);
    await fails({ "/alias/random/new": [400, { error: "limit for jane@example.com" }] }, "alias_failed");
    expect(JSON.stringify(addressChoice(ctx, id))).not.toContain("jane");
    await addressFor(ctx, id, "mailco", simpleLogin());
    expect(addressChoice(ctx, id)).toMatchObject({ problem: null, made: 1 });
  });

  test("only a person chooses", async () => {
    const agent = await openContext(paths, "claude-code");
    expect(() => setAddressChoice(agent, id, { mode: "plus" })).toThrow("Only a person");
  });

  test("mail to a company's own address lands in its thread, unsigned; other mail still isn't kept", async () => {
    syncCatalogIfChanged(ctx);
    setMailbox(ctx, id, { host: "imap.example.com", port: 993, user: "jane", password: "pw", secure: true });
    setAddressChoice(ctx, id, { mode: "plus" });
    const to = await addressFor(ctx, id, "mailco");
    const now = new Date("2026-12-07T12:00:00Z");
    const message = (n: number, address: string): InboxMessage => ({
      id: `<${n}@desk.example>`,
      from: "help@desk.example",
      to: [address],
      folder: "spam",
      date: now,
      subject: "Your request",
      text: "Done.",
      dkimPass: ["desk.example"],
    });
    const r = await checkMail(ctx, now, async () => [message(1, to), message(2, "jane@example.com")]);
    expect(r.kept).toBe(1);
    expect(listMailThreads(ctx)).toMatchObject([{ broker: "mailco", received: 1 }]);
  });
});

describe("a reply typed on the Email page", () => {
  const now = new Date("2026-12-07T12:00:00Z");
  const outbox = () => {
    const sent: OutgoingMail[] = [];
    return { sent, send: async (_box: unknown, mail: OutgoingMail) => void sent.push(mail) };
  };
  beforeEach(async () => {
    syncCatalogIfChanged(ctx);
    setMailbox(ctx, id, {
      host: "imap.example.com",
      port: 993,
      user: "jane@example.com",
      password: "pw",
      secure: true,
      send: { host: "smtp.example.com", port: 465, secure: true },
    });
    const question: InboxMessage = {
      id: "<1@mailco.com>",
      from: "agent@mailco.com",
      to: ["jane@example.com"],
      folder: "inbox",
      date: now,
      subject: "Your request",
      text: "Which city?",
      dkimPass: ["mailco.com"],
    };
    await checkMail(ctx, now, async () => [question]);
  });

  test("goes out from the address made for the company, like every letter", async () => {
    const box = outbox();
    setAddressChoice(ctx, id, { mode: "plus" });
    await replyToThread(ctx, id, "mailco", "Tempe.", now, box);
    expect(box.sent[0]).toMatchObject({
      from: "jane@example.com",
      to: "agent@mailco.com",
      replyTo: "jane+co-mailco@example.com",
      inReplyTo: "<1@mailco.com>",
    });

    setAddressChoice(ctx, id, { mode: "catch_all", domain: "jane-doe.example" });
    await replyToThread(ctx, id, "mailco", "Tempe.", now, box);
    expect(box.sent[1]).toMatchObject({ from: "mailco@jane-doe.example", replyTo: "mailco@jane-doe.example" });

    setAddressChoice(ctx, id, { mode: "simplelogin", apiKey: "sl-key" });
    await replyToThread(ctx, id, "mailco", "Tempe.", now, { ...box, ...simpleLogin() });
    expect(box.sent[2]!.to).toBe("reply+abc@alias.example");
    // The thread names the company, so the next reply doesn't go to a relay of the relay.
    expect(getMailThread(ctx, id, "mailco", { reveal: true }).messages.at(-1)!.to).toBe("agent@mailco.com");
  });

  test("that can't have its address waits, and the reason shows on the inbox until one goes", async () => {
    const box = outbox();
    setAddressChoice(ctx, id, { mode: "simplelogin", apiKey: "sl-key" });
    const refused = { ...box, ...simpleLogin({ "/v2/mailboxes": [401, {}] }) };
    const reply = (deps: typeof refused) => replyToThread(ctx, id, "mailco", "Tempe.", now, deps);
    await expect(reply(refused)).rejects.toThrow("SimpleLogin didn't accept the API key");
    // Never from the plain address instead.
    expect(box.sent).toEqual([]);
    expect(mailboxes(ctx)[0]).toMatchObject({
      lastSend: { ok: false },
      problem: { code: "no_address_made", message: expect.stringContaining("API key") },
    });
    await reply({ ...box, ...simpleLogin() });
    expect(mailboxes(ctx)[0]!.problem).toBeNull();
  });

  test("that the mail server refuses shows on the inbox too", async () => {
    const send = async () => {
      throw Object.assign(new Error("bad login for jane@example.com"), { code: "EAUTH", responseCode: 535 });
    };
    await expect(replyToThread(ctx, id, "mailco", "Tempe.", now, { send })).rejects.toThrow("didn't go");
    expect(mailboxes(ctx)[0]!.problem?.code).toBe("bad_password");
  });
});
