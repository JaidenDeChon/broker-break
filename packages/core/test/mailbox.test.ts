import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { ImapFlow } from "imapflow";
import { autopilotStatus } from "../src/autopilot-switch";
import { type Context, initialize, openContext } from "../src/context";
import { saveCredential } from "../src/credentials";
import { event, settings } from "../src/db/schema";
import { smtpSender } from "../src/email-optouts";
import { lastMailCheck, mailboxes, recordMailSend } from "../src/email-threads";
import { checkMail, type ImapReader, imapFetcher, readFolders } from "../src/mail";
import { checkCertificate } from "../src/mail-certificate";
import { type MailFailureCode, mailFailure } from "../src/mail-failures";
import {
  cancelMailSignIn,
  checkMailSignIn,
  finishMailSignIn,
  mailboxLogin,
  mailProviders,
  mailSignIn,
  startMailSignIn,
} from "../src/mail-oauth";
import {
  addPerson,
  getInbox,
  getMailbox,
  type Mailbox,
  setMailbox,
  setMailboxCertificate,
  setOptOutEmail,
} from "../src/people";
import { setSetting } from "../src/settings";
import { tempPaths } from "./helpers";
import { imapServer, selfSigned, smtpServer } from "./mail-servers";

const MICROSOFT_ID = "11111111-2222-3333-4444-555555555555";
const GOOGLE_ID = "1234-abc.apps.googleusercontent.com";
const PORT = 4321;
const T0 = Date.parse("2026-12-07T12:00:00Z");
const at = (seconds: number) => new Date(T0 + seconds * 1000);

let paths: ReturnType<typeof tempPaths>;
let ctx: Context;
let personId: string;
let closers: (() => void)[] = [];

beforeEach(async () => {
  for (const v of ["MICROSOFT", "GOOGLE"]) process.env[`PD_${v}_MAIL_FILE`] = "/nonexistent";
  paths = tempPaths();
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "dashboard");
  personId = addPerson(ctx, { displayName: "Jane", jurisdiction: "AZ", consent: true }).id;
  setOptOutEmail(ctx, personId, "jane@example.com");
});
afterEach(() => {
  setSystemTime();
  for (const close of closers) close();
  closers = [];
  paths.cleanup();
  for (const v of ["MICROSOFT", "GOOGLE"]) delete process.env[`PD_${v}_MAIL_FILE`];
});

const running = async <T extends { close: () => void }>(server: Promise<T>) => {
  const s = await server;
  closers.push(s.close);
  return s;
};

/** A stand-in for the providers: answers in order, and what they were asked. */
function provider(...answers: ([number, unknown] | Error)[]) {
  const asked: { url: string; body: Record<string, string> }[] = [];
  const fake = async (url: unknown, init?: RequestInit) => {
    asked.push({ url: String(url), body: Object.fromEntries(new URLSearchParams(String(init?.body))) });
    const next = answers.shift();
    if (!next) throw new Error("asked once too often");
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next[1]), { status: next[0] });
  };
  return { asked, fetch: fake as unknown as typeof fetch };
}

const idToken = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`;
const tokens = (n: number, over: object = {}) => ({
  access_token: `access-${n}`,
  refresh_token: `refresh-${n}`,
  expires_in: 3600,
  id_token: idToken({ email: "Jane@example.com" }),
  ...over,
});
const DEVICE = {
  device_code: "device-secret",
  user_code: "ABCD1234",
  verification_uri: "https://www.microsoft.com/link",
  interval: 5,
  expires_in: 900,
};
const pending = (error: string): [number, unknown] => [400, { error, error_description: "for jane@example.com" }];

async function signedIn(send = false) {
  saveCredential(ctx, "microsoft_mail", MICROSOFT_ID);
  const p = provider([200, DEVICE], [200, tokens(1)]);
  await startMailSignIn(ctx, personId, { provider: "microsoft", send, dashboardPort: PORT }, { ...p, now: at(0) });
  expect((await checkMailSignIn(ctx, personId, { ...p, now: at(6) })).state).toBe("done");
  return p;
}

const passwordBox = (over: Partial<Mailbox> = {}) => ({
  host: "imap.example.com",
  port: 993,
  user: "jane",
  password: "pw",
  secure: true,
  ...over,
});
const caught = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => e,
  );

describe("signing in with Microsoft", () => {
  test("a code to type, polite polling, then an inbox that reads and never says its tokens", async () => {
    saveCredential(ctx, "microsoft_mail", MICROSOFT_ID);
    const p = provider([200, DEVICE], pending("authorization_pending"), pending("slow_down"), [
      200,
      tokens(1, { scope: "https://outlook.office.com/IMAP.AccessAsUser.All" }),
    ]);
    const started = await startMailSignIn(
      ctx,
      personId,
      { provider: "microsoft", dashboardPort: PORT },
      { ...p, now: at(0) },
    );
    expect(started).toMatchObject({ state: "waiting", userCode: "ABCD1234", page: "https://www.microsoft.com/link" });
    expect(JSON.stringify(started)).not.toContain("device-secret");
    expect(p.asked[0]!.url).toContain("/consumers/oauth2/v2.0/devicecode");
    expect(p.asked[0]!.body).toMatchObject({ client_id: MICROSOFT_ID });

    // Asked too early, Microsoft isn't bothered.
    await checkMailSignIn(ctx, personId, { ...p, now: at(2) });
    expect(p.asked).toHaveLength(1);
    await checkMailSignIn(ctx, personId, { ...p, now: at(6) });
    const slower = await checkMailSignIn(ctx, personId, { ...p, now: at(12) });
    expect(slower).toMatchObject({ state: "waiting", checkEverySeconds: 10 });
    // Two screens at once redeem the code once.
    const both = await Promise.all([1, 2].map(() => checkMailSignIn(ctx, personId, { ...p, now: at(30) })));
    expect(both.map((v) => v.state)).toEqual(["done", "done"]);
    expect(p.asked).toHaveLength(4);

    expect(getMailbox(ctx, personId)).toMatchObject({
      host: "outlook.office365.com",
      user: "jane@example.com",
      send: null,
      auth: { type: "oauth", refreshToken: "refresh-1" },
    });
    const shown = JSON.stringify([getInbox(ctx, personId), mailSignIn(ctx, personId), mailboxes(ctx)]);
    expect(shown).toContain('"signedInWith":"microsoft"');
    const stored = JSON.stringify([ctx.db.select().from(settings).all(), ctx.db.select().from(event).all()]);
    for (const secret of ["refresh-1", "access-1", "device-secret", MICROSOFT_ID]) {
      expect(shown).not.toContain(secret);
      expect(stored).not.toContain(secret);
    }
    expect(stored).not.toContain("jane@example.com");
  });

  test("without a client ID it says to save one; a wrong one is explained", async () => {
    const start = () =>
      startMailSignIn(
        ctx,
        personId,
        { provider: "microsoft", dashboardPort: PORT },
        provider([400, { error: "unauthorized_client" }]),
      );
    expect(await caught(start())).toMatchObject({ code: "oauth_client_missing" });
    expect(mailProviders(ctx).map((p) => p.client)).toEqual([null, null]);
    expect(() => saveCredential(ctx, "microsoft_mail", "nope")).toThrow("four dashes");
    expect(() => saveCredential(ctx, "microsoft_mail", `${MICROSOFT_ID}:../evil`)).toThrow("tenant");
    saveCredential(ctx, "microsoft_mail", MICROSOFT_ID);
    expect(await caught(start())).toMatchObject({ message: expect.stringContaining("public client flows") });
    expect(mailProviders(ctx)[0]).toMatchObject({ id: "microsoft", client: "dashboard" });
  });

  test("declined, timed out, stopped, or mail access left out: failed, in plain words, with the old inbox kept", async () => {
    setMailbox(ctx, personId, passwordBox());
    saveCredential(ctx, "microsoft_mail", MICROSOFT_ID);
    const attempt = async (answer: [number, unknown], when = 6) => {
      const p = provider([200, DEVICE], answer);
      await startMailSignIn(ctx, personId, { provider: "microsoft", dashboardPort: PORT }, { ...p, now: at(0) });
      return checkMailSignIn(ctx, personId, { ...p, now: at(when) });
    };
    expect((await attempt(pending("authorization_declined"))).problem).toContain("declined");
    expect((await attempt([200, {}], 901)).problem).toContain("out of time");
    expect((await attempt([200, tokens(1, { scope: "openid" })])).problem).toContain("wasn't allowed");
    expect((await attempt([200, tokens(1, { id_token: undefined })])).problem).toContain("which inbox");
    await attempt(pending("authorization_pending"));
    expect(cancelMailSignIn(ctx, personId)).toMatchObject({ state: "failed" });
    expect(getMailbox(ctx, personId)).toMatchObject({ host: "imap.example.com", password: "pw" });
  });

  test("only a person can sign an inbox in", async () => {
    const agent = await openContext(paths, "claude-code");
    saveCredential(ctx, "microsoft_mail", MICROSOFT_ID);
    const start = startMailSignIn(agent, personId, { provider: "microsoft", dashboardPort: PORT }, provider());
    expect(await caught(start)).toMatchObject({ code: "person_only" });
  });

  test("a work tenant uses its own sign-in page and sending server", async () => {
    saveCredential(ctx, "microsoft_mail", `${MICROSOFT_ID}:example.com`);
    const p = provider([200, DEVICE], [200, tokens(1)]);
    const input = { provider: "microsoft", send: true, dashboardPort: PORT } as const;
    await startMailSignIn(ctx, personId, input, { ...p, now: at(0) });
    await checkMailSignIn(ctx, personId, { ...p, now: at(6) });
    expect(p.asked[1]!.url).toBe("https://login.microsoftonline.com/example.com/oauth2/v2.0/token");
    expect(getMailbox(ctx, personId)!.send).toEqual({ host: "smtp.office365.com", port: 587, secure: false });
  });
});

describe("signing in with Google", () => {
  const start = async (over: { now?: Date } = {}) => {
    saveCredential(ctx, "google_mail", `${GOOGLE_ID}:shh-secret`);
    const input = { provider: "google", send: true, dashboardPort: PORT } as const;
    const v = await startMailSignIn(ctx, personId, input, { now: at(0), ...over });
    return new URL(v.url!);
  };

  test("the browser comes back to this computer, or its address is pasted; PKCE and a one-use state guard it", async () => {
    const url = await start();
    expect(url.origin).toBe("https://accounts.google.com");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      redirect_uri: "http://127.0.0.1:4321",
      code_challenge_method: "S256",
      access_type: "offline",
      scope: "openid email https://mail.google.com/",
    });
    expect(url.toString()).not.toContain("shh-secret");

    const state = url.searchParams.get("state");
    const back = `http://127.0.0.1:4321/?state=${state}&code=one-time`;
    const p = provider([200, tokens(1, { scope: "openid https://mail.google.com/" })]);
    const opts = { ...p, now: at(60) };
    expect(await caught(finishMailSignIn(ctx, "http://127.0.0.1:4321/?state=wrong&code=x", opts))).toMatchObject({
      code: "sign_in_not_waiting",
    });
    expect(await caught(finishMailSignIn(ctx, "one-time", opts))).toMatchObject({ code: "invalid_sign_in" });
    expect(await caught(finishMailSignIn(ctx, back, { ...opts, personId: "per_other" }))).toMatchObject({
      code: "sign_in_not_waiting",
    });
    expect(await finishMailSignIn(ctx, back, opts)).toEqual({ state: "done", provider: "google", personId });

    const sent = p.asked[0]!.body;
    const challenge = new Bun.CryptoHasher("sha256").update(sent.code_verifier!).digest("base64url");
    expect(url.searchParams.get("code_challenge")).toBe(challenge);
    expect(sent).toMatchObject({
      code: "one-time",
      client_secret: "shh-secret",
      redirect_uri: "http://127.0.0.1:4321",
    });
    expect(getMailbox(ctx, personId)).toMatchObject({
      host: "imap.gmail.com",
      send: { host: "smtp.gmail.com", port: 465, secure: true },
    });
    expect(await caught(finishMailSignIn(ctx, back, opts))).toMatchObject({ code: "sign_in_not_waiting" });
  });

  test("declined at Google, or no answer: failed, and starting again works", async () => {
    const state = (await start()).searchParams.get("state");
    const declined = `http://127.0.0.1:4321/?state=${state}&error=access_denied`;
    expect(await finishMailSignIn(ctx, declined, { now: at(5) })).toMatchObject({ state: "failed" });
    const again = (await start()).searchParams.get("state");
    const back = `http://127.0.0.1:4321/?state=${again}&code=c`;
    const down = await finishMailSignIn(ctx, back, { ...provider(new Error("jane@example.com")), now: at(5) });
    expect(down.state).toBe("failed");
    expect(down.problem).toContain("didn't answer");
  });
});

describe("keeping a sign-in working", () => {
  test("a token is used until just before it ends, then renewed once for everyone waiting, and saved", async () => {
    await signedIn();
    const box = () => getMailbox(ctx, personId)!;
    const p = provider([200, { access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }]);
    expect(await mailboxLogin(ctx, personId, box(), { ...p, now: at(600) })).toEqual({
      user: "jane@example.com",
      accessToken: "access-1",
    });
    expect(p.asked).toHaveLength(0);
    const old = box();
    const logins = await Promise.all([1, 2].map(() => mailboxLogin(ctx, personId, old, { ...p, now: at(3500) })));
    expect(logins.map((l) => "accessToken" in l && l.accessToken)).toEqual(["access-2", "access-2"]);
    expect(p.asked).toHaveLength(1);
    expect(p.asked[0]!.body).toMatchObject({ grant_type: "refresh_token", refresh_token: "refresh-1" });
    expect(box().auth).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2" });
    // Whoever still holds the older copy gets the renewed token too.
    expect(await mailboxLogin(ctx, personId, old, { ...p, now: at(3600) })).toMatchObject({ accessToken: "access-2" });
  });

  test("a revoked sign-in is a recorded problem, not a crash; a provider that's down is tried again", async () => {
    await signedIn();
    const box = getMailbox(ctx, personId)!;
    const renew = (...answers: Parameters<typeof provider>) =>
      caught(mailboxLogin(ctx, personId, box, { ...provider(...answers), now: at(4000) }));
    expect(mailFailure(await renew(pending("invalid_grant")))).toEqual({
      code: "needs_sign_in",
      message: "Microsoft asks you to sign in again.",
      retry: false,
    });
    expect(mailFailure(await renew([503, {}]))).toMatchObject({ code: "server_unreachable", retry: true });
    expect(mailFailure(await renew([429, {}]))).toMatchObject({ code: "rate_limited", retry: true });
    expect(mailFailure(await renew(pending("invalid_client")))).toMatchObject({ code: "needs_sign_in", retry: false });

    const realFetch = globalThis.fetch;
    globalThis.fetch = provider(pending("invalid_grant")).fetch;
    try {
      // The real fetcher: the renewal fails before any mail server is asked.
      setSystemTime(at(4000));
      const r = await checkMail(ctx, at(4000), imapFetcher);
      expect(r.failed).toEqual([personId]);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(mailboxes(ctx)[0]!.problem).toEqual({
      code: "needs_sign_in",
      message: "Microsoft asks you to sign in again.",
    });
    // A check that works clears it.
    await checkMail(ctx, at(5000), async () => []);
    expect(mailboxes(ctx)[0]!.problem).toBeNull();
  });

  test("editing the inbox keeps the sign-in, but its token goes nowhere else", async () => {
    await signedIn();
    const { host, port, user, secure } = getMailbox(ctx, personId)!;
    const same = { host, port, user, secure };
    setMailbox(ctx, personId, { ...same, send: { host: "smtp-mail.outlook.com", port: 587, secure: false } });
    expect(getMailbox(ctx, personId)!.auth).toMatchObject({ type: "oauth", refreshToken: "refresh-1" });
    const elsewhere = { host: "smtp.example.com", port: 465, secure: true };
    expect(() => setMailbox(ctx, personId, { ...same, send: elsewhere })).toThrow("Microsoft's own server");
    expect(() => setMailbox(ctx, personId, { ...same, host: "imap.example.com" })).toThrow("password");
    setMailbox(ctx, personId, { ...same, password: "typed" });
    expect(getMailbox(ctx, personId)!.auth).toBeUndefined();
  });

  test("a mailbox saved before sign-ins existed still loads", async () => {
    const old = passwordBox({ send: { host: "smtp.example.com", port: 465, secure: true } });
    setSetting(ctx.db, "optout.mailbox", ctx.vault.seal(JSON.stringify(old), "settings.optout_mailbox"), personId);
    setSetting(ctx.db, "mail.check", { at: at(0).toISOString(), ok: false, okAt: null }, personId);
    expect(getMailbox(ctx, personId)).toEqual(old);
    expect(await mailboxLogin(ctx, personId, old)).toEqual({ user: "jane", pass: "pw" });
    expect(getInbox(ctx, personId).mailbox).toMatchObject({ signedInWith: null, certificate: null });
    expect(mailboxes(ctx)[0]).toMatchObject({ connected: true, problem: null, signedInWith: null });
  });
});

const mail = (from: string, id: string, headers: string[] = []) =>
  [
    `Message-ID: <${id}>`,
    `From: ${from}`,
    "To: Jane <Jane+co-x@example.com>",
    ...headers,
    "Subject: Hi",
    "",
    "Hello",
  ].join("\r\n");

describe("reading the inbox and its spam folder", () => {
  const read = async (folders: Parameters<typeof imapServer>[0]) => {
    const server = await running(imapServer(folders));
    const outcomes: string[] = [];
    // imapFetcher insists on TLS, which this server hasn't; readFolders gets a real client without it.
    const imap = new ImapFlow({
      host: "127.0.0.1",
      port: server.port,
      secure: false,
      doSTARTTLS: false,
      auth: { user: "jane", pass: "pw" },
      logger: false,
    });
    await imap.connect();
    const found = await readFolders(imap, "h", at(0), (o) => outcomes.push(o));
    await imap.logout();
    return { found, outcomes };
  };

  test("the flagged spam folder is read after the inbox, with who each mail was for", async () => {
    const { found, outcomes } = await read({
      INBOX: { mail: [mail("a@x.example", "1@x")] },
      Spam: { mail: [mail("no@x.example", "wrong@x")] },
      Odd: { flags: "\\Junk", mail: [mail("b@x.example", "2@x", ["Delivered-To: <jane@example.com>"])] },
    });
    expect(found.map((m) => [m.id, m.folder])).toEqual([
      ["<1@x>", "inbox"],
      ["<2@x>", "spam"],
    ]);
    expect(found[1]!.to).toEqual(["jane+co-x@example.com", "jane@example.com"]);
    expect(outcomes).toEqual(["read"]);
  });

  test("an unflagged one is found by name; none at all is fine", async () => {
    const named = await read({ INBOX: {}, "INBOX/Junk E-mail": { mail: [mail("b@x.example", "2@x")] } });
    expect(named.found.map((m) => m.folder)).toEqual(["spam"]);
    expect((await read({ INBOX: {} })).outcomes).toEqual(["missing"]);
  });

  test("a spam folder that won't open is noted and never fails the check", async () => {
    setMailbox(ctx, personId, passwordBox());
    const opened: string[] = [];
    const client = {
      getMailboxLock: async (path: string) => {
        opened.push(path);
        if (path !== "INBOX") throw new Error("no");
        return { path, release() {} };
      },
      search: async () => [],
      list: async () => [{ name: "Spam", path: "Spam", flags: new Set() }],
    } as unknown as ImapReader;
    const r = await checkMail(ctx, at(0), (_box, since, onSpam) => readFolders(client, "h", since, onSpam));
    expect(r).toMatchObject({ checked: 1, failed: [] });
    expect(opened).toEqual(["INBOX", "Spam"]);
    expect(lastMailCheck(ctx, personId)).toMatchObject({ ok: true, problem: null, spam: "failed" });
  });
});

const local = selfSigned("IP:127.0.0.1");
const elsewhere = selfSigned("DNS:bridge.example");

describe.skipIf(!local || !elsewhere)("a mail server's own certificate", () => {
  const letter = {
    from: "jane@example.com",
    to: "privacy@example.org",
    replyTo: "jane@example.com",
    subject: "Hi",
    text: "Hello",
    messageId: "<1@example.com>",
  };

  test("only a certificate is taken, and what's wrong is said", () => {
    const refuse = (pem: string, why: string, now?: Date) => expect(() => checkCertificate(pem, now)).toThrow(why);
    refuse("hello", "isn't a PEM certificate");
    refuse(local!.key + local!.cert, "private key");
    refuse(local!.cert.replace(/\n.{20}/, "\nAAAA"), "damaged");
    refuse(local!.cert, "expired", new Date("2100-01-01"));
    refuse("x".repeat(70_000), "too big");
    expect(checkCertificate(`Bag attributes\n${local!.cert}\n\n`)).toBe(local!.cert);
  });

  test("the inbox is read once its certificate is saved, also under another name, and never without", async () => {
    const server = await running(imapServer({ INBOX: { mail: [mail("a@x.example", "1@x")] } }, { pem: elsewhere! }));
    setMailbox(ctx, personId, passwordBox({ host: "127.0.0.1", port: server.port }));
    const problem = async () => {
      await checkMail(ctx, at(0), imapFetcher);
      return mailboxes(ctx)[0]!.problem?.code;
    };
    expect(await problem()).toBe("certificate");
    setMailboxCertificate(ctx, personId, local!.cert);
    expect(await problem()).toBe("certificate");
    expect(server.lines).toEqual([]);
    const saved = setMailboxCertificate(ctx, personId, elsewhere!.cert);
    expect(saved.certificate!.fingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(await problem()).toBeUndefined();
    // Editing the same inbox keeps it; removing it brings the check back.
    setMailbox(ctx, personId, { ...passwordBox({ host: "127.0.0.1", port: server.port }), password: undefined });
    expect(await problem()).toBeUndefined();
    setMailboxCertificate(ctx, personId, null);
    expect(await problem()).toBe("certificate");
  });

  const box = (port: number, over: Partial<Mailbox> = {}): Mailbox => ({
    ...passwordBox(),
    send: { host: "127.0.0.1", port, secure: true },
    certificate: local!.cert,
    ...over,
  });
  const oauth: Partial<Mailbox> = {
    password: "",
    auth: { type: "oauth", provider: "microsoft", refreshToken: "r" },
    login: async () => ({ user: "jane@example.com", accessToken: "token-1" }),
  };

  test("a letter goes out with the certificate, and with a sign-in's token", async () => {
    const server = await running(smtpServer({}, local!));
    await smtpSender(box(server.port), letter);
    await smtpSender(box(server.port, oauth), letter);
    const [password, token] = server.lines.filter((l) => l.startsWith("AUTH "));
    expect(password).toStartWith("AUTH PLAIN");
    expect(Buffer.from(token!.split(" ")[2]!, "base64").toString()).toBe(
      "user=jane@example.com\x01auth=Bearer token-1\x01\x01",
    );
    const none = await caught(smtpSender(box(server.port, { certificate: undefined }), letter));
    expect(mailFailure(none).code).toBe("certificate");
  });

  test("what real servers and clients say becomes a code, never their words", async () => {
    const sending = async (answers: Record<string, string>, over: Partial<Mailbox> = {}) => {
      const server = await running(smtpServer(answers, local!));
      return mailFailure(await caught(smtpSender(box(server.port, over), letter)));
    };
    const cases: [MailFailureCode, boolean, Record<string, string>, Partial<Mailbox>?][] = [
      ["bad_password", false, { AUTH: "535 5.7.8 bad login for jane@example.com" }],
      ["needs_sign_in", false, { AUTH: "535 5.7.3 Authentication unsuccessful" }, oauth],
      ["needs_sign_in", false, { AUTH: "535 5.7.139 Authentication unsuccessful, basic authentication is disabled." }],
      [
        "sending_refused",
        false,
        { AUTH: "535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled for the Mailbox." },
        oauth,
      ],
      ["rate_limited", true, { AUTH: "454 4.7.0 try later" }],
      ["rate_limited", true, { "RCPT TO": "521 limit of 50 emails per hour for jane@example.com" }],
      ["rate_limited", true, { "MAIL FROM": "451 4.7.1 greylisted" }],
      ["sending_refused", false, { "RCPT TO": "550 5.1.1 no such user" }],
      ["sending_refused", true, { "RCPT TO": "452 4.2.2 mailbox full" }],
      ["sending_refused", false, { ".": "554 5.2.252 SendAsDenied; jane@example.com" }],
    ];
    for (const [code, retry, answers, over] of cases) {
      const f = await sending(answers, over);
      expect([JSON.stringify(answers), f.code, f.retry]).toEqual([JSON.stringify(answers), code, retry]);
      expect(f.message).not.toContain("jane");
    }

    const reading = async (login: string, over: Partial<Mailbox> = {}) => {
      const server = await running(imapServer({ INBOX: {} }, { login, pem: local! }));
      const inbox = { ...passwordBox(), host: "127.0.0.1", port: server.port, certificate: local!.cert, ...over };
      return mailFailure(await caught(imapFetcher(inbox, at(0))));
    };
    expect(await reading("NO [AUTHENTICATIONFAILED] jane@example.com")).toMatchObject({ code: "bad_password" });
    expect(await reading("NO [UNAVAILABLE] later")).toMatchObject({ code: "rate_limited", retry: true });
    const shut = await reading("NO AUTHENTICATE failed.", oauth);
    expect(shut).toMatchObject({ code: "needs_sign_in", message: expect.stringContaining("IMAP") });
    const gone = await running(imapServer({}));
    gone.close();
    const nobody = { ...passwordBox(), host: "127.0.0.1", port: gone.port };
    expect(mailFailure(await caught(imapFetcher(nobody, at(0))))).toMatchObject({ code: "server_unreachable" });
  }, 30_000);
});

test("anything unknown is other; how the last letter went shows on the inbox", () => {
  for (const e of [undefined, "x", new Error("jane@example.com")]) expect(mailFailure(e).code).toBe("other");
  setMailbox(ctx, personId, passwordBox({ send: { host: "smtp.example.com", port: 465, secure: true } }));
  recordMailSend(ctx, personId, at(0), mailFailure({ code: "EAUTH", responseCode: 535, command: "AUTH PLAIN" }));
  expect(mailboxes(ctx)[0]).toMatchObject({ lastSend: { ok: false }, problem: { code: "bad_password" } });
  // Said beside the person too, until a letter goes. With sending turned off there's nothing to say.
  const gaps = () => autopilotStatus(ctx).people[0]!.gaps;
  expect(gaps()).toEqual(["sending_problem"]);
  setMailbox(ctx, personId, passwordBox({ send: null }));
  expect(mailboxes(ctx)[0]!.problem).toBeNull();
  expect(gaps()).toEqual(["inbox_reads_only"]);
  setMailbox(ctx, personId, passwordBox({ send: { host: "smtp.example.com", port: 465, secure: true } }));
  recordMailSend(ctx, personId, at(1), null);
  expect(mailboxes(ctx)[0]!.problem).toBeNull();
  expect(gaps()).toEqual([]);
});
