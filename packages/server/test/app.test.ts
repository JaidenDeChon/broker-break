import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addPerson,
  type Context,
  connectionPause,
  countDue,
  createBackup,
  getMailbox,
  initialize,
  listPeople,
  nextJob,
  openContext,
  RunLog,
  readKey,
  recentActivity,
  reportJob,
  restoreBackup,
  type ScanJob,
  schema,
  setMailbox,
  setOptOutEmail,
  setSetting,
  startAgentRun,
  syncCatalogIfChanged,
  toRecoveryCode,
} from "@broker-break/core";
import { quietMonitoring } from "../../core/test/helpers";
import { createApp } from "../src/app";
import { changePassword, Sessions, setPassword } from "../src/auth";
import { PhoneUploads } from "../src/phone";
import { lastCheck, startScheduler, tick } from "../src/scheduler";
import { SoftPasskey } from "./authenticator";

let root: string;
let ctx: Context;
const paths = () => ({ dataDir: join(root, "data"), keyFile: join(root, "vault.key") });

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "pd-server-"));
  const brokers = join(root, "brokers");
  Bun.spawnSync(["mkdir", "-p", brokers]);
  writeFileSync(
    join(brokers, "testco.yaml"),
    `slug: testco
name: TestCo
domain: testco.com
category: people_search
tier: 1
search: { url: "https://testco.com/s/{name_slug}", by: [name] }
opt_out: { method: form, url: "https://testco.com/optout", needs: [listing_url] }
recheck_days: 30
sources: [{ title: test, url: "https://example.org" }]
`,
  );
  process.env.PD_BROKERS_DIR = brokers;
  await initialize(paths(), { actor: "test" });
  ctx = await openContext(paths(), "dashboard");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  delete process.env.PD_BROKERS_DIR;
});

function client(app = createApp(ctx)) {
  let cookie = "";
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(path, {
      method,
      headers: {
        Host: "localhost:4321",
        ...(method !== "GET" ? { "X-Broker-Break": "1", "Content-Type": "application/json" } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      },
      ...(body ? { body: body instanceof Uint8Array ? body : JSON.stringify(body) } : {}),
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0]!;
    return res;
  };
  return {
    call,
    // biome-ignore lint/suspicious/noExplicitAny: test responses are checked field by field
    json: async (method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<any> =>
      (await call(method, path, body, headers)).json(),
  };
}

describe("dashboard API", () => {
  test("first run: set a password, then everything needs the session", async () => {
    const c = client();
    expect(await c.json("GET", "/api/session")).toEqual({ signedIn: false, needsPassword: true, hasPasskeys: false });
    expect((await c.call("GET", "/api/people")).status).toBe(401);
    expect((await c.call("POST", "/api/setup", { password: "short" })).status).toBe(400);
    expect((await c.call("POST", "/api/setup", { password: "correct horse battery" })).status).toBe(200);
    expect((await c.call("GET", "/api/people")).status).toBe(200);
    expect((await c.call("POST", "/api/setup", { password: "another long one" })).status).toBe(400);

    const other = client();
    expect((await other.call("POST", "/api/login", { password: "wrong password!" })).status).toBe(400);
    expect((await other.call("POST", "/api/login", { password: "correct horse battery" })).status).toBe(200);
    expect((await other.call("GET", "/api/overview")).status).toBe(200);
  });

  test("the agent's browser: Chromium until Camoufox is downloaded", async () => {
    const c = client();
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    const info = await c.json("GET", "/api/browser");
    expect(info).toMatchObject({ engine: "chromium", using: "chromium", camoufox: { installed: false, job: null } });
    const refused = await c.call("PUT", "/api/browser", { engine: "camoufox" });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: { field: string } }).error.field).toBe("engine");
    expect((await c.call("PUT", "/api/browser", { engine: "netscape" })).status).toBe(400);
    expect(await c.json("PUT", "/api/browser", { engine: "chromium" })).toEqual({ engine: "chromium" });
    expect(await c.json("DELETE", "/api/browser/camoufox")).toEqual({ removed: true });
  });

  test("breach watch Check now says where to add a key when there isn't one", async () => {
    const c = client();
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    const res = await c.call("POST", "/api/breaches/check");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain("Settings > Breach watch");
  });

  test("a forgotten password: the recovery code sets a new one and signs in", async () => {
    const c = client();
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    const other = client();
    await other.call("POST", "/api/login", { password: "correct horse battery" });
    const anon = client();
    const code = toRecoveryCode(readKey(paths()));
    const typo = await anon.json("POST", "/api/password/reset", { recoveryCode: "1234", password: "a new password" });
    expect(typo.error.field).toBe("recoveryCode");
    const elsewhere = toRecoveryCode(new Uint8Array(32).fill(7));
    const wrong = await anon.json("POST", "/api/password/reset", {
      recoveryCode: elsewhere,
      password: "new password!",
    });
    expect(wrong.error.code).toBe("wrong_recovery_code");
    expect(
      (await anon.json("POST", "/api/password/reset", { recoveryCode: code, password: "short" })).error.field,
    ).toBe("password");
    expect(
      (await anon.call("POST", "/api/password/reset", { recoveryCode: code, password: "a new password" })).status,
    ).toBe(200);
    expect((await anon.call("GET", "/api/people")).status).toBe(200);
    // Everyone else is signed out, and the old password is gone.
    expect((await other.call("GET", "/api/people")).status).toBe(401);
    expect((await other.call("POST", "/api/login", { password: "correct horse battery" })).status).toBe(400);
  });

  test("refuses other hosts and changes without the header", async () => {
    const c = client();
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    expect((await c.call("GET", "/api/people", undefined, { Host: "evil.example" })).status).toBe(421);
    const res = await c.call("POST", "/api/people", { displayName: "X" }, { "X-Broker-Break": "" });
    expect(res.status).toBe(403);
  });

  test("only the exact open paths skip sign-in, and other sites are refused", async () => {
    const c = client();
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    const anon = client();
    expect((await anon.call("GET", "/api/people/session")).status).toBe(401);
    expect((await anon.call("GET", "/api/x/login")).status).toBe(401);
    const crossSite: Record<string, string>[] = [
      { "Sec-Fetch-Site": "cross-site" },
      { Origin: "https://evil.example" },
    ];
    for (const headers of crossSite) {
      expect((await c.call("GET", "/api/people", undefined, headers)).status).toBe(403);
    }
    expect((await c.call("GET", "/api/people", undefined, { "Sec-Fetch-Site": "same-origin" })).status).toBe(200);
    expect((await c.call("GET", "/api/people", undefined, { Origin: "http://localhost:4321" })).status).toBe(200);
  });

  test("serves the dashboard's pages, and unknown API paths are a JSON 404", async () => {
    const web = join(root, "web");
    Bun.spawnSync(["mkdir", "-p", join(web, "assets")]);
    writeFileSync(join(web, "index.html"), '<div id="root"></div>');
    writeFileSync(join(web, "assets", "app.js"), "console.log(1)");
    const c = client(createApp(ctx, { webDir: web }));
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    expect(await (await c.call("GET", "/board")).text()).toContain('id="root"');
    expect(await (await c.call("GET", "/assets/app.js")).text()).toBe("console.log(1)");
    expect((await c.call("GET", "/assets/old-build.js")).status).toBe(404);
    const missing = await c.call("GET", "/api/nope");
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe("not_found");
  });

  test("bad bodies are a 400, not a crash", async () => {
    const c = client();
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    const res = await c.call("POST", "/api/people", undefined, { "Content-Type": "application/json" });
    expect(res.status).toBe(400);
    expect((await c.json("POST", "/api/people", { displayName: 5 })).error.code).toBe("bad_request");
    expect((await c.call("POST", "/api/login", undefined)).status).toBe(400);
  });

  test("first-run setup can't be won twice, and a new password ends old sessions", async () => {
    const [a, b] = [client(), client()];
    const results = await Promise.all([
      a.call("POST", "/api/setup", { password: "first long password" }),
      b.call("POST", "/api/setup", { password: "second long password" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const winner = results[0]!.status === 200 ? a : b;
    expect((await winner.call("GET", "/api/people")).status).toBe(200);
    await setPassword({ ...ctx, actor: "cli" }, "a brand new password");
    expect((await winner.call("GET", "/api/people")).status).toBe(401);
  });

  test("the password is changed with the current one; other browsers are signed out, this one stays", async () => {
    const [a, b] = [client(), client()];
    await a.call("POST", "/api/setup", { password: "correct horse battery" });
    await b.call("POST", "/api/login", { password: "correct horse battery" });
    const wrong = await a.json("POST", "/api/password", { current: "not it at all", password: "a brand new password" });
    expect(wrong.error).toMatchObject({ code: "bad_password", field: "current" });
    const weak = await a.json("POST", "/api/password", { current: "correct horse battery", password: "short" });
    expect(weak.error).toMatchObject({ code: "weak_password", field: "password" });
    expect(
      (await a.call("POST", "/api/password", { current: "correct horse battery", password: "a brand new password" }))
        .status,
    ).toBe(200);
    expect((await a.call("GET", "/api/people")).status).toBe(200);
    expect((await b.call("GET", "/api/people")).status).toBe(401);
    expect((await b.call("POST", "/api/login", { password: "a brand new password" })).status).toBe(200);
    const logged = JSON.stringify(recentActivity(ctx, { limit: 500 }));
    expect(logged).not.toContain("a brand new password");
    expect(logged).not.toContain("correct horse battery");
  });

  test("a change from an older session can't undo a reset made meanwhile", async () => {
    const a = client();
    await a.call("POST", "/api/setup", { password: "correct horse battery" });
    const s = new Sessions(ctx);
    const verified = s.checkPassword("correct horse battery");
    await verified;
    await setPassword({ ...ctx, actor: "cli" }, "the reset password");
    await expect(
      changePassword(
        ctx,
        { checkPassword: () => verified } as unknown as Sessions,
        "correct horse battery",
        "a later password!",
      ),
    ).rejects.toThrow("changed somewhere else");
    expect(await new Sessions(ctx).login("the reset password")).toBeTruthy();
  });

  test("wrong passwords lock sign-in after five tries, even sent at once", async () => {
    await setPassword({ ...ctx, actor: "cli" }, "correct horse battery");
    const s = new Sessions(ctx);
    const tries = await Promise.allSettled(Array.from({ length: 7 }, () => s.login("wrong password!")));
    const codes = tries.map((t) => (t.status === "rejected" ? (t.reason as { code: string }).code : "ok"));
    expect(codes.filter((c) => c === "bad_password")).toHaveLength(5);
    expect(codes.filter((c) => c === "locked")).toHaveLength(2);
    await expect(s.login("correct horse battery")).rejects.toThrow("Too many tries");
  });

  test("passkeys: added with the password again, then sign in without it", async () => {
    const origin = { Origin: "http://localhost:4321" };
    const c = client();
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    const key = new SoftPasskey();

    // Adding one asks for the password again.
    const wrong = await c.call("POST", "/api/passkeys/options", { password: "wrong password!" }, origin);
    expect(wrong.status).toBe(400);
    const opts = await c.json("POST", "/api/passkeys/options", { password: "correct horse battery" }, origin);
    expect(opts.rp.id).toBe("localhost");
    expect(opts.authenticatorSelection.userVerification).toBe("required");
    const reg = { name: "Laptop", response: await key.register(opts) };
    expect((await c.call("POST", "/api/passkeys", reg, origin)).status).toBe(200);
    // A challenge is used once.
    const again = await c.call("POST", "/api/passkeys", reg, origin);
    expect(again.status).toBe(400);
    const list = await c.json("GET", "/api/passkeys");
    expect(list).toEqual([
      { id: key.credentialId, name: "Laptop", rpId: "localhost", createdAt: expect.any(String), lastUsedAt: null },
    ]);
    expect(JSON.stringify(list)).not.toContain("publicKey");

    // Sign in from another browser with just the passkey.
    const other = client();
    expect((await other.json("GET", "/api/session")).hasPasskeys).toBe(true);
    // Only passkeys made at this host name can sign in here.
    expect((await other.json("GET", "/api/session", undefined, { Host: "127.0.0.1:4321" })).hasPasskeys).toBe(false);
    const signIn = await other.json("POST", "/api/passkey/options", {}, origin);
    const res = await other.call("POST", "/api/passkey/login", { response: await key.signIn(signIn) }, origin);
    expect(res.status).toBe(200);
    expect((await other.call("GET", "/api/people")).status).toBe(200);
    expect((await c.json("GET", "/api/passkeys"))[0].lastUsedAt).toEqual(expect.any(String));

    // The same answer can't be replayed.
    const replay = client();
    const reused = await replay.call("POST", "/api/passkey/login", { response: await key.signIn(signIn) }, origin);
    expect(reused.status).toBe(400);
    expect((await replay.call("GET", "/api/people")).status).toBe(401);

    // Removing the passkey ends the sessions it started; the password one stays.
    expect((await c.call("DELETE", `/api/passkeys/${key.credentialId}`)).status).toBe(200);
    expect((await other.call("GET", "/api/people")).status).toBe(401);
    expect((await c.call("GET", "/api/people")).status).toBe(200);

    // A new password removes every passkey, so whoever knew the old one is out.
    const second = new SoftPasskey();
    const opts2 = await c.json("POST", "/api/passkeys/options", { password: "correct horse battery" }, origin);
    await c.call("POST", "/api/passkeys", { name: "Phone", response: await second.register(opts2) }, origin);
    expect(await c.json("GET", "/api/passkeys")).toHaveLength(1);
    await setPassword({ ...ctx, actor: "cli" }, "a brand new password");
    await c.call("POST", "/api/login", { password: "a brand new password" });
    expect(await c.json("GET", "/api/passkeys")).toEqual([]);
  });

  test("passkeys refuse other origins, IP addresses, unverified users and unknown keys", async () => {
    const origin = { Origin: "http://localhost:4321" };
    const c = client();
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    const pw = { password: "correct horse battery" };
    const ip = await c.json("POST", "/api/passkeys/options", pw, { Origin: "http://127.0.0.1:4321" });
    expect(ip.error.code).toBe("passkey_ip");

    // Signed at another origin than the one it was sent from.
    const stray = new SoftPasskey("http://localhost:9999");
    let opts = await c.json("POST", "/api/passkeys/options", pw, origin);
    expect(
      (await c.call("POST", "/api/passkeys", { name: "x", response: await stray.register(opts) }, origin)).status,
    ).toBe(400);

    // No user verification (no fingerprint or PIN): refused.
    const lax = new SoftPasskey(undefined, false);
    opts = await c.json("POST", "/api/passkeys/options", pw, origin);
    expect(
      (await c.call("POST", "/api/passkeys", { name: "x", response: await lax.register(opts) }, origin)).status,
    ).toBe(400);

    // A key this dashboard never saw.
    const stranger = new SoftPasskey();
    await stranger.register({ challenge: "x", rp: { id: "localhost" } });
    const anon = client();
    const signIn = await anon.json("POST", "/api/passkey/options", {}, origin);
    const res = await anon.json("POST", "/api/passkey/login", { response: await stranger.signIn(signIn) }, origin);
    expect(res.error.code).toBe("passkey_failed");
    expect(await c.json("GET", "/api/passkeys")).toEqual([]);
  });

  test("a form error names the field it's about", async () => {
    const c = client();
    expect((await c.json("POST", "/api/setup", { password: "short" })).error).toMatchObject({
      code: "weak_password",
      field: "password",
    });
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    const add = (body: object) =>
      c.json("POST", "/api/people", { displayName: "Jane", jurisdiction: "AZ", consent: true, ...body });
    expect((await add({ displayName: " " })).error.field).toBe("displayName");
    const second = await add({
      identifiers: [
        { kind: "name", value: "Jane Doe" },
        { kind: "city", value: "Tempe" },
      ],
    });
    expect(second.error).toMatchObject({ code: "invalid_identifier", field: "identifiers.1" });
    // A bad opt-out address is caught before the person is added, not after.
    expect((await add({ optOutEmail: "not-an-email" })).error.field).toBe("optOutEmail");
    expect(await c.json("GET", "/api/people")).toEqual([]);

    const p = await add({});
    expect((await c.json("POST", `/api/people/${p.id}/identifiers`, { kind: "phone", value: "12" })).error.field).toBe(
      "value",
    );
    const box = { host: "imap.example.com", port: 993, user: "jane", password: "", secure: true };
    expect((await c.json("PUT", `/api/people/${p.id}/mailbox`, box)).error.field).toBe("password");
    expect((await c.json("PUT", `/api/people/${p.id}/mailbox`, { ...box, port: 0 })).error.field).toBe("port");
    expect((await c.json("PUT", "/api/sms", { from: "+16025550100", to: ["555"] })).error.field).toBe("to");
    expect((await c.json("PUT", "/api/discord", { channelId: "x", allowedUserIds: [] })).error.field).toBe("channelId");
    expect((await c.json("PUT", "/api/credentials/twilio", { value: `AC${"0".repeat(32)}:nope` })).error.field).toBe(
      "token",
    );
    // An error that isn't about one field names none.
    expect((await c.json("GET", "/api/people/per_missing")).error.field).toBeUndefined();
  });

  test("forms get saved values back, but never a saved password", async () => {
    const c = client();
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    const p = await c.json("POST", "/api/people", {
      displayName: "Jane",
      jurisdiction: "AZ",
      consent: true,
      optOutEmail: "jane.optout@example.com",
    });
    const box = { host: "imap.example.com", port: 993, user: "jane", password: "app-pass", secure: true };
    await c.json("PUT", `/api/people/${p.id}/mailbox`, box);
    const inbox = await c.json("GET", `/api/people/${p.id}/inbox`);
    expect(inbox).toEqual({
      optOutEmail: "jane.optout@example.com",
      mailbox: {
        host: "imap.example.com",
        port: 993,
        user: "jane",
        secure: true,
        send: null,
        signedInWith: null,
        certificate: null,
      },
    });
    const { password: _, ...noPassword } = box;
    // Same server and user without a password keeps the saved one; a new server needs it again.
    expect((await c.json("PUT", `/api/people/${p.id}/mailbox`, { ...noPassword, port: 143 })).hasMailbox).toBe(true);
    expect(getMailbox(ctx, p.id)).toMatchObject({ port: 143, password: "app-pass" });
    const moved = await c.json("PUT", `/api/people/${p.id}/mailbox`, { ...noPassword, host: "imap.evil.example" });
    expect(moved.error.field).toBe("password");
    expect(getMailbox(ctx, p.id)?.host).toBe("imap.example.com");
    // Turning sending on: a new place the password goes, so it's typed again.
    const send = { host: "smtp.example.com", port: 465, secure: true };
    expect((await c.json("PUT", `/api/people/${p.id}/mailbox`, { ...noPassword, send })).error.field).toBe("password");
    await c.json("PUT", `/api/people/${p.id}/mailbox`, { ...box, send });
    expect((await c.json("GET", `/api/people/${p.id}/inbox`)).mailbox.send).toEqual(send);

    await c.json("PUT", "/api/sms", { from: "+16025550100", to: ["+16025550101"] });
    expect(await c.json("GET", "/api/sms/numbers")).toEqual(["+16025550101"]);
    const actions = recentActivity(ctx, { limit: 50 }).map((e) => e.action);
    expect(actions).toContain("person.inbox.reveal");
    expect(actions).toContain("sms.numbers.reveal");
  });

  test("people, listings, the drawer, evidence and tasks", async () => {
    const c = client();
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    const p = await c.json("POST", "/api/people", {
      displayName: "Jane",
      jurisdiction: "AZ",
      consent: true,
      identifiers: [{ kind: "name", value: "Jane Doe" }],
    });
    expect(p.identifierCounts).toEqual({ name: 1 });
    quietMonitoring(ctx, p.id);
    expect(
      (await c.json("POST", "/api/people", { displayName: "T", jurisdiction: "Narnia", consent: true })).error.code,
    ).toBe("unknown_jurisdiction");

    const shot = join(root, "shot.png");
    writeFileSync(shot, "png-bytes");
    const job = nextJob(ctx, { kind: "scan" }).job as ScanJob;
    reportJob(ctx, job.id, {
      result: "found",
      listings: [{ url: "https://testco.com/p/1", matched: ["name"], confidence: 50, evidence: shot }],
    });
    const [l] = await c.json("GET", "/api/listings");
    expect(l.status).toBe("needs_human");
    expect(l.url).toBeUndefined();
    const detail = await c.json("GET", `/api/listings/${l.id}`);
    expect(detail.url).toBe("https://testco.com/p/1");
    expect(detail.tasks).toHaveLength(1);
    // Opening it again is logged, but reveals stay out of the listing's own history.
    const again = await c.json("GET", `/api/listings/${l.id}`);
    expect(again.history.some((h: { action: string }) => h.action.endsWith(".reveal"))).toBe(false);
    const ev = await c.call("GET", `/api/evidence/${l.id}`);
    expect(ev.headers.get("content-type")).toBe("image/png");
    expect(ev.headers.get("content-security-policy")).toBe("sandbox");
    expect(await ev.text()).toBe("png-bytes");

    // The credit freeze checklist and the printable report.
    expect((await c.json("PUT", `/api/people/${p.id}/freeze/equifax`, { frozen: "yes" })).error.code).toBe(
      "bad_request",
    );
    const frozen = await c.json("PUT", `/api/people/${p.id}/freeze/equifax`, { frozen: true });
    expect(frozen.find((b: { id: string }) => b.id === "equifax").frozenAt).toBeTruthy();
    expect((await c.json("PUT", `/api/people/${p.id}/freeze/nope`, { frozen: true })).error.code).toBe(
      "unknown_bureau",
    );
    expect((await c.call("GET", "/api/people/per_missing/report")).status).toBe(404);
    const report = await c.json("GET", `/api/people/${p.id}/report`);
    expect(report.totals.listings).toBe(1);
    expect(JSON.stringify(report)).not.toContain("https://");

    const [t] = await c.json("GET", "/api/tasks?links=1");
    // The card links straight to the listing to review.
    expect(t.guide.links).toEqual([{ label: "Open the listing", url: "https://testco.com/p/1" }]);
    expect(
      (await c.json("POST", `/api/tasks/${t.id}/done`, { decision: "match", urls: ["https://testco.com/p/2"] })).error
        .code,
    ).toBe("invalid_decision");
    expect((await c.json("POST", `/api/tasks/${t.id}/done`, {})).error.code).toBe("decision_required");
    expect((await c.json("POST", `/api/tasks/${t.id}/done`, { decision: "match" })).decision).toBe("match");
    const [card] = await c.json("GET", "/api/overview");
    expect(card).toMatchObject({ displayName: "Jane", openListings: 1, waitingOnYou: 0 });
    const trend = await c.json("GET", "/api/trend?days=3");
    expect(trend.points.at(-1)[p.id]).toBe(1);
    const stats = await c.json("GET", "/api/stats");
    expect(stats).toMatchObject({ open: 1, removed: 0, waitingOnYou: 0, byStatus: { found: 1 } });
    expect((await c.json("GET", "/api/activity")).some((e: { action: string }) => e.action === "listing.reveal")).toBe(
      true,
    );
  });

  test("token use by range, in the viewer's time zone", async () => {
    const c = client();
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    const week = await c.json("GET", "/api/usage?range=week&tz=America%2FPhoenix");
    expect(week.points).toHaveLength(7);
    expect(week.totals).toMatchObject({ tokens: 0, runs: 0 });
    expect((await c.json("GET", "/api/usage?range=decade")).error.code).toBe("invalid_args");
    expect((await c.json("GET", "/api/usage?range=week&tz=Mars%2FOlympus")).error.code).toBe("invalid_args");
  });

  test("agent runs: the list, a run, its log masked unless asked, and stop", async () => {
    const c = client();
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    addPerson(ctx, {
      displayName: "Jane",
      jurisdiction: "AZ",
      consent: true,
      identifiers: [{ kind: "name", value: "Jane Example" }],
    });
    const run = startAgentRun({ ...ctx, actor: "scheduler" }, { actor: "claude-code", provider: "claude" });
    new RunLog(ctx, run).message("Looking for Jane Example.");
    expect((await c.json("GET", "/api/status")).currentRun).toMatchObject({ id: run, number: 1 });
    expect(await c.json("GET", "/api/runs")).toMatchObject([{ id: run, status: "running" }]);
    expect(await c.json("GET", "/api/runs/current")).toMatchObject({ id: run, number: 1 });
    expect(await c.json("GET", `/api/runs/${run}`)).toMatchObject({ number: 1, canStop: false });
    expect((await c.json("GET", `/api/runs/${run}/steps`)).steps[0].body).toBe("Looking for [name].");
    expect((await c.json("GET", `/api/runs/${run}/steps?reveal=1`)).steps[0].body).toBe("Looking for Jane Example.");
    expect(recentActivity(ctx).some((e) => e.action === "agent_run.reveal")).toBe(true);
    expect((await c.json("POST", `/api/runs/${run}/stop`)).error.code).toBe("run_not_running");
    expect((await c.json("GET", "/api/runs/run_nope")).error.code).toBe("run_not_found");
  });

  test("settings show token usage and only accept valid values", async () => {
    const c = client();
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    const s = await c.json("GET", "/api/settings");
    expect(s.find((x: { key: string }) => x.key === "frequency.full_sweep_days").tokenUsage).toBeString();
    expect((await c.json("PUT", "/api/settings/frequency.full_sweep_days", { value: 200 })).error.code).toBe(
      "invalid_setting",
    );
    expect((await c.json("PUT", "/api/settings/optout.send_id_without_asking", { value: true })).value).toBe(true);
  });

  test("CAPTCHAs: the switch, the local model, and a field error for a bad name", async () => {
    const c = client();
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    const before = await c.json("GET", "/api/captcha");
    expect(before).toMatchObject({ model: null, agentTries: true, pull: null });
    expect(before.suggested.model).toBeString();
    const bad = await c.json("PUT", "/api/captcha/model", { model: "no good!", baseUrl: "" });
    expect(bad.error.field).toBe("model");
    const saved = await c.json("PUT", "/api/captcha/model", {
      model: "qwen2.5vl:3b",
      baseUrl: "http://ollama:11434/x",
    });
    expect(saved.model).toEqual({ model: "qwen2.5vl:3b", baseUrl: "http://ollama:11434" });
    expect((await c.json("PUT", "/api/settings/captcha.agent_tries", { value: false })).value).toBe(false);
    expect((await c.json("GET", "/api/captcha")).agentTries).toBe(false);
    expect((await c.json("DELETE", "/api/captcha/model")).model).toBeNull();
    expect((await c.call("GET", "/api/tasks/tsk_none/captcha-picture")).status).toBe(404);
  });

  test("the agent's AI: pick any provider, the key goes in and never comes back", async () => {
    const c = client();
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    const before = await c.json("GET", "/api/agent");
    expect(before.providers.map((p: { id: string }) => p.id)).toContain("openai");
    const saved = await c.json("PUT", "/api/agent", {
      provider: "gemini",
      model: "gemini-3.8-flash",
      apiKey: "g-secret",
    });
    expect(saved).toMatchObject({ provider: "gemini", hasKey: true, sees: "Google", problem: null });
    const shown = JSON.stringify([await c.json("GET", "/api/agent"), await c.json("GET", "/api/status")]);
    expect(shown).not.toContain("g-secret");
    expect((await c.json("GET", "/api/status")).agent.name).toBe("Gemini (Google)");
    expect((await c.json("PUT", "/api/agent", { provider: "nope" })).error.code).toBe("bad_request");
    expect((await c.json("PUT", "/api/agent", { provider: "openai" })).error.code).toBe("agent_not_configured");
  });

  test("signing in to an inbox, its certificate and how letters are addressed; nothing secret comes back", async () => {
    process.env.PD_MICROSOFT_MAIL_FILE = "/nonexistent";
    process.env.PD_GOOGLE_MAIL_FILE = "/nonexistent";
    try {
      const reads: string[] = [];
      const idToken = `x.${Buffer.from(JSON.stringify({ email: "jane@example.com" })).toString("base64url")}.x`;
      const answers = [
        { device_code: "device-secret", user_code: "ABCD1234", interval: 5, expires_in: 900 },
        { access_token: "access-secret", refresh_token: "refresh-secret", expires_in: 3600, id_token: idToken },
      ];
      const app = createApp(ctx, {
        mail: {
          fetch: async (box) => {
            reads.push(box.host);
            return [];
          },
          oauth: { fetch: (async () => Response.json(answers.shift() ?? {})) as unknown as typeof fetch },
        },
      });
      const c = client(app);
      await c.call("POST", "/api/setup", { password: "correct horse battery" });
      const jane = await c.json("POST", "/api/people", { displayName: "Jane", jurisdiction: "AZ", consent: true });
      const signIn = `/api/people/${jane.id}/mailbox/sign-in`;

      expect((await c.json("POST", signIn, { provider: "google" })).error.code).toBe("oauth_client_missing");
      expect((await c.call("POST", signIn, { provider: "yahoo" })).status).toBe(400);
      const google = "1234-abc.apps.googleusercontent.com:client-secret";
      expect((await c.call("PUT", "/api/credentials/google_mail", { value: google })).status).toBe(200);
      const microsoft = "11111111-2222-3333-4444-555555555555";
      expect((await c.call("PUT", "/api/credentials/microsoft_mail", { value: microsoft })).status).toBe(200);

      const device = await c.json("POST", signIn, { provider: "microsoft" });
      expect(device).toMatchObject({ state: "waiting", userCode: "ABCD1234" });
      expect(await c.json("POST", `${signIn}/check`)).toEqual(device);
      expect(await c.json("DELETE", signIn)).toMatchObject({ state: "failed" });

      // Opened under another name, Google still comes back to this computer's own port, with no session there.
      const { url } = await c.json("POST", signIn, { provider: "google", send: true });
      expect(new URL(url).searchParams.get("redirect_uri")).toBe("http://127.0.0.1:4321");
      const back = (state: string | null) =>
        app.request(`http://127.0.0.1:4321/?state=${state}&code=one-time`, {
          headers: { Host: "127.0.0.1:4321", "Sec-Fetch-Site": "cross-site" },
        });
      expect((await back("guess")).status).toBe(400);
      const landed = await back(new URL(url).searchParams.get("state"));
      expect([landed.status, await landed.text()]).toEqual([
        200,
        "Signed in. Close this page and go back to Broker Break.",
      ]);
      const state = await c.json("GET", signIn);
      expect(state).toMatchObject({ state: "done", providers: [{ client: "dashboard" }, { client: "dashboard" }] });
      const inbox = await c.json("GET", `/api/people/${jane.id}/inbox`);
      expect(inbox.mailbox).toMatchObject({ user: "jane@example.com", signedInWith: "google" });
      expect((await c.json("POST", `${signIn}/finish`, { address: "nonsense" })).error.field).toBe("address");

      const certificate = `/api/people/${jane.id}/mailbox/certificate`;
      expect((await c.json("PUT", certificate, { certificate: "nonsense" })).error).toMatchObject({
        code: "invalid_certificate",
        field: "certificate",
      });
      expect(await c.json("DELETE", certificate)).toMatchObject({ certificate: null });
      const addresses = `/api/people/${jane.id}/addresses`;
      const choice = await c.json("PUT", addresses, { mode: "simplelogin", apiKey: "sl-secret" });
      expect(await c.json("GET", addresses)).toEqual(choice);
      expect(choice).toMatchObject({ mode: "simplelogin", hasKey: true });
      expect((await c.call("PUT", addresses, { mode: "nope" })).status).toBe(400);

      // Read once right after connecting.
      await Bun.sleep(10);
      expect(reads).toEqual(["imap.gmail.com"]);
      const shown = JSON.stringify([device, state, inbox, choice, await c.json("GET", "/api/mail")]);
      for (const secret of ["device-secret", "access-secret", "refresh-secret", "client-secret", "sl-secret"]) {
        expect(shown).not.toContain(secret);
      }
    } finally {
      delete process.env.PD_MICROSOFT_MAIL_FILE;
      delete process.env.PD_GOOGLE_MAIL_FILE;
    }
  });

  test("setup: services, inboxes and saved AI setups from the dashboard; no secret comes back", async () => {
    process.env.PD_DISCORD_TOKEN_FILE = "/nonexistent";
    process.env.PD_TWILIO_FILE = "/nonexistent";
    process.env.PD_HIBP_KEY_FILE = "/nonexistent";
    try {
      const c = client();
      await c.call("POST", "/api/setup", { password: "correct horse battery" });
      expect(await c.json("GET", "/api/setup/progress")).toMatchObject({ people: { done: false } });
      const token = "fake-bot-token-for-tests.only.not-a-real-discord-token";
      expect((await c.call("PUT", "/api/credentials/discord_token", { value: token })).status).toBe(200);
      expect((await c.call("PUT", "/api/credentials/nope", { value: "x" })).status).toBe(400);
      expect(
        (
          await c.call("PUT", "/api/discord", {
            channelId: "112233445566778899",
            allowedUserIds: ["998877665544332211"],
          })
        ).status,
      ).toBe(200);
      expect((await c.call("PUT", "/api/sms", { from: "+16025550100", to: ["+16025550111"] })).status).toBe(200);

      const jane = await c.json("POST", "/api/people", { displayName: "Jane", jurisdiction: "AZ", consent: true });
      const box = {
        host: "imap.example.com",
        port: 993,
        user: "jane.optout@example.com",
        password: "pw-123",
        secure: true,
      };
      expect((await c.call("PUT", `/api/people/${jane.id}/mailbox`, box)).status).toBe(200);
      expect((await c.call("PUT", `/api/people/${jane.id}/mailbox`, { ...box, port: "x" })).status).toBe(400);

      const progress = await c.json("GET", "/api/setup/progress");
      expect(progress).toMatchObject({
        people: { done: true, count: 1 },
        discord: { done: true, token: "dashboard" },
        sms: { done: false, credentials: null, numbers: 1 },
        inbox: { withMailbox: 1 },
      });
      const shown = JSON.stringify(progress) + JSON.stringify(await c.json("GET", `/api/people/${jane.id}`));
      for (const secret of [token, "pw-123", "+16025550111"]) expect(shown).not.toContain(secret);
      expect((await c.call("DELETE", `/api/people/${jane.id}/mailbox`)).status).toBe(200);
      expect((await c.call("DELETE", "/api/credentials/discord_token")).status).toBe(200);
      expect((await c.json("GET", "/api/setup/progress")).discord.done).toBe(false);

      // A person's own setting, then back to the household's.
      await c.call("PUT", "/api/settings/frequency.full_sweep_days", { value: 7, person: jane.id });
      const reset = await c.json("DELETE", `/api/settings/frequency.full_sweep_days?person=${jane.id}`);
      expect(reset).toMatchObject({ overridden: false, value: 30 });

      // Saved AI setups: switch back to one, then forget it.
      await c.call("PUT", "/api/agent", { provider: "openai", model: "a", apiKey: "sk-one" });
      await c.call("PUT", "/api/agent", { provider: "openrouter", model: "x/y", apiKey: "or-two" });
      const info = await c.json("GET", "/api/agent");
      expect(JSON.stringify(info)).not.toContain("sk-one");
      const openai = info.saved.find((a: { provider: string }) => a.provider === "openai");
      expect((await c.json("POST", `/api/agent/saved/${openai.id}/use`)).provider).toBe("openai");
      expect((await c.call("DELETE", `/api/agent/saved/${openai.id}`)).status).toBe(200);
      expect((await c.json("POST", "/api/setup/finish")).finishedAt).not.toBeNull();
    } finally {
      delete process.env.PD_DISCORD_TOKEN_FILE;
      delete process.env.PD_TWILIO_FILE;
      delete process.env.PD_HIBP_KEY_FILE;
    }
  });

  test("backup downloads one archive that restores into an empty folder", async () => {
    const c = client();
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    addPerson(ctx, { displayName: "Jane", jurisdiction: "AZ", consent: true });
    const res = await c.call("GET", "/api/backup");
    expect(res.headers.get("content-disposition")).toContain(".bbbackup");
    const archive = join(root, "b.bbbackup");
    writeFileSync(archive, new Uint8Array(await res.arrayBuffer()));
    expect(new TextDecoder().decode(new Uint8Array(await Bun.file(archive).arrayBuffer())).includes("Jane")).toBe(
      false,
    );

    const restored = { dataDir: join(root, "restored"), keyFile: join(root, "vault.key") };
    await restoreBackup(restored, archive);
    const back = await openContext(restored, "test");
    expect((await import("@broker-break/core")).listPeople(back).map((p) => p.displayName)).toEqual(["Jane"]);
    await expect(restoreBackup(restored, archive)).rejects.toThrow("already has a database");
    // pd restore - passes the archive's bytes (read from stdin).
    const fromBytes = { dataDir: join(root, "from-bytes"), keyFile: join(root, "vault.key") };
    expect((await restoreBackup(fromBytes, new Uint8Array(await Bun.file(archive).arrayBuffer()))).restored).toBe(1);
    // A folder with only a leftover -wal file is in use too.
    const walOnly = { dataDir: join(root, "wal-only"), keyFile: join(root, "vault.key") };
    Bun.spawnSync(["mkdir", "-p", walOnly.dataDir]);
    writeFileSync(join(walOnly.dataDir, "broker-break.db-wal"), "");
    await expect(restoreBackup(walOnly, archive)).rejects.toThrow("already has a database");
    expect(createBackup(ctx).length).toBeGreaterThan(100);
  });
});

describe("the monthly message", () => {
  test("a person picks where it goes, tests it, and a check sends it on the 1st", async () => {
    const { id } = addPerson(ctx, {
      displayName: "Jane",
      jurisdiction: "AZ",
      consent: true,
      identifiers: [{ kind: "name", value: "Jane Doe" }],
    });
    quietMonitoring(ctx, id);
    const sent: { to: string; subject: string }[] = [];
    const monthly = { mail: async (_box: unknown, m: { to: string; subject: string }) => void sent.push(m) };
    const c = client(createApp(ctx, { monthly }));
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    const choice = { channel: "email", email: "jane@example.com", timeZone: "America/Phoenix" };
    expect((await c.json("PUT", "/api/monthly", choice)).error.message).toContain("No opt-out inbox can send");
    setOptOutEmail(ctx, id, "jane.optout@example.com");
    setMailbox(ctx, id, {
      host: "imap.example.com",
      port: 993,
      user: "jane",
      password: "pw",
      secure: true,
      send: { host: "smtp.example.com", port: 465, secure: true },
    });
    const bad = await c.json("PUT", "/api/monthly", { ...choice, email: "nope" });
    expect(bad.error.field).toBe("email");
    expect(await c.json("PUT", "/api/monthly", choice)).toMatchObject({ channel: "email", problem: null });
    // The address comes only from its own route, which is logged.
    expect(JSON.stringify(await c.json("GET", "/api/monthly"))).not.toContain("jane@example.com");
    expect(await c.json("GET", "/api/monthly/email")).toEqual({ email: "jane@example.com" });
    expect((await c.json("GET", "/api/monthly/preview?channel=email&tz=America/Phoenix")).subject).toStartWith(
      "Broker",
    );
    expect(await c.json("POST", "/api/monthly/test")).toEqual({ ok: true });

    // The middle of next month: whatever today is, this month's message is due by then.
    const now = new Date();
    const later = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 15));
    expect((await tick(ctx, { hibpKey: "", monthly }, later)).monthly).toMatchObject({ sent: true });
    expect((await tick(ctx, { hibpKey: "", monthly }, later)).monthly).toBeNull();
    expect(sent.map((m) => m.to)).toEqual(["jane@example.com", "jane@example.com"]);
    expect((await c.json("GET", "/api/messages")).messages).toHaveLength(1);
  });
});

describe("scheduler", () => {
  test("a tick syncs, queues and starts an agent only when work is due", async () => {
    const runs: number[] = [];
    const runAgent = async (_c: Context, o: { maxJobs: number }) => runs.push(o.maxJobs);
    expect((await tick(ctx, { runAgent, maxJobsPerRun: 3, hibpKey: "" })).due).toBe(0);
    quietMonitoring(
      ctx,
      addPerson(ctx, {
        displayName: "Jane",
        jurisdiction: "AZ",
        consent: true,
        identifiers: [{ kind: "name", value: "Jane Doe" }],
      }).id,
    );
    const r = await tick(ctx, { runAgent, maxJobsPerRun: 3, hibpKey: "" });
    expect(r.due).toBe(1);
    expect(runs).toEqual([3]);
  });

  test("with an HIBP key, a tick checks breaches after the agent, and a failure doesn't fail the tick", async () => {
    addPerson(ctx, {
      displayName: "Jane",
      jurisdiction: "AZ",
      consent: true,
      identifiers: [
        { kind: "name", value: "Jane Doe" },
        { kind: "email", value: "jane@example.com" },
      ],
    });
    const order: string[] = [];
    const fake = (async () => {
      order.push("hibp");
      return Response.json([{ Name: "Adobe", BreachDate: "2013-10-04" }]);
    }) as unknown as typeof fetch;
    const runAgent = async () => void order.push("agent");
    const r = await tick(ctx, { runAgent, hibpKey: "k", fetch: fake });
    expect(order).toEqual(["agent", "hibp"]);
    expect(r.breaches).toMatchObject({ checked: 1 });
    expect((await tick(ctx, { runAgent, hibpKey: "k", fetch: fake })).breaches).toBeUndefined(); // not due
    const broken = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    const failed = await tick(ctx, { hibpKey: "k", fetch: broken }, new Date(Date.now() + 8 * 86_400_000));
    expect(failed.breaches).toEqual({ error: "Have I Been Pwned answered 503." });
    expect(failed.error).toBeUndefined();
  });

  test("an agent failure is recorded apart from the tick, and runs don't overlap", async () => {
    quietMonitoring(
      ctx,
      addPerson(ctx, {
        displayName: "Jane",
        jurisdiction: "AZ",
        consent: true,
        identifiers: [{ kind: "name", value: "Jane Doe" }],
      }).id,
    );
    const r = await tick(ctx, {
      hibpKey: "",
      runAgent: async () => {
        throw new Error("No Claude credential.");
      },
    });
    expect(r).toMatchObject({ due: 1, agentError: "No Claude credential." });
    expect(r.error).toBeUndefined();

    let release = () => {};
    const s = startScheduler(
      { ...ctx, actor: "scheduler" },
      { hibpKey: "", runAgent: () => new Promise<void>((res) => (release = res)) },
    );
    try {
      expect(await s.runNow()).toEqual({ started: true });
      expect(await s.runNow()).toEqual({ started: false, reason: "already_running" });
    } finally {
      release();
      s.stop();
    }
  });

  test("each tick records whether a run happened, and why not when none did", async () => {
    const opts = { hibpKey: "" };
    const outcome = async (o: Parameters<typeof tick>[1]) => (await tick(ctx, { ...opts, ...o })).outcome;
    // Nothing due: no run, and the dashboard says so rather than "Started".
    expect(await outcome({ runAgent: async () => ({ ran: true }) })).toMatchObject({ kind: "idle" });
    expect(lastCheck(ctx)?.outcome.kind).toBe("idle");

    quietMonitoring(
      ctx,
      addPerson(ctx, {
        displayName: "Jane",
        jurisdiction: "AZ",
        consent: true,
        identifiers: [{ kind: "name", value: "Jane Doe" }],
      }).id,
    );
    expect(await outcome({})).toEqual({
      kind: "problem",
      message: "Work is due, but this app was started with agent runs turned off (pd serve --no-agent).",
    });
    const reason = "You run your own agent (Settings > AI agent), so the app doesn't start one.";
    expect(await outcome({ runAgent: async () => ({ ran: false, reason }) })).toEqual({
      kind: "problem",
      message: reason,
    });
    expect(
      await outcome({
        runAgent: async () => {
          throw new Error("No Claude credential.");
        },
      }),
    ).toEqual({ kind: "problem", message: "The agent couldn't run: No Claude credential." });
    expect(await outcome({ runAgent: async () => ({ ran: true }) })).toEqual({
      kind: "ran",
      message: "The run finished.",
    });
    expect(lastCheck(ctx)?.outcome.kind).toBe("ran");

    // Sites blocking the connection pause the queue: the check names that, not "nothing due".
    setSetting(ctx.db, "connection.block", { sites: ["a", "b", "c"], pausedAt: new Date().toISOString() });
    expect(await outcome({ runAgent: async () => ({ ran: true }) })).toMatchObject({
      kind: "problem",
      reason: "connection_paused",
      message: expect.stringContaining("sites keep blocking this internet connection"),
    });
  });

  test("Run anyway lifts the connection pause before it checks", async () => {
    const runs: number[] = [];
    const runNow = async () => {
      runs.push(countDue(ctx));
      return { started: true };
    };
    const c = client(createApp(ctx, { runNow }));
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    quietMonitoring(
      ctx,
      addPerson(ctx, {
        displayName: "Jane",
        jurisdiction: "AZ",
        consent: true,
        identifiers: [{ kind: "name", value: "Jane Doe" }],
      }).id,
    );
    syncCatalogIfChanged(ctx);
    setSetting(ctx.db, "connection.block", { sites: ["testco"], pausedAt: new Date().toISOString() });
    expect(await c.json("POST", "/api/scheduler/run")).toEqual({ started: true });
    expect(connectionPause(ctx.db, new Date())).not.toBeNull(); // a plain check leaves the pause alone
    expect(await c.json("POST", "/api/scheduler/run", { resumeConnection: true })).toEqual({ started: true });
    expect(connectionPause(ctx.db, new Date())).toBeNull();
    expect(runs).toEqual([0, 1]);
  });

  test("Check now follows its tick until it ends", async () => {
    let release: (() => void) | null = null;
    const s = startScheduler(
      { ...ctx, actor: "scheduler" },
      { hibpKey: "", runAgent: () => new Promise<void>((res) => (release = res)) },
    );
    const c = client(createApp(ctx, { runNow: s.runNow, checkState: s.check }));
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    quietMonitoring(
      ctx,
      addPerson(ctx, {
        displayName: "Jane",
        jurisdiction: "AZ",
        consent: true,
        identifiers: [{ kind: "name", value: "Jane Doe" }],
      }).id,
    );
    const check = () => c.json("GET", "/api/scheduler/check");
    try {
      expect(await c.json("POST", "/api/scheduler/run")).toEqual({ started: true });
      expect(typeof (await check()).runningSince).toBe("string");
      for (let i = 0; !release && i < 400; i++) await Bun.sleep(5);
      expect((await check()).runningSince).not.toBeNull(); // the agent is still going
      // It ends without saying it ran: the check says no run happened instead of "Started".
      (release as (() => void) | null)?.();
      let done = await check();
      for (let i = 0; done.runningSince && i < 400; i++) {
        await Bun.sleep(5);
        done = await check();
      }
      expect(done).toMatchObject({
        runningSince: null,
        last: { outcome: { kind: "problem", message: "Work is due, but the agent didn't start a run." } },
      });
    } finally {
      (release as (() => void) | null)?.();
      s.stop();
    }
  });
});

describe("message bridges", () => {
  test("run only once set up, and only in the process holding the lease", async () => {
    const { bridgePass } = await import("../src/bridges");
    const { holdLease, saveCredential, setDiscordSetup } = await import("@broker-break/core");
    process.env.PD_DISCORD_TOKEN_FILE = "/nonexistent";
    try {
      expect(await bridgePass(ctx, "discord", "me", 60_000)).toBeNull();
      saveCredential(ctx, "discord_token", "fake-bot-token-for-tests.only.not-a-real-discord-token");
      setDiscordSetup(ctx, { channelId: "112233445566778899", allowedUserIds: ["998877665544332211"] });
      // Another process (the discord service) holds it: this one stays out of the way.
      expect(holdLease(ctx, "discord", "service", 60_000)).toBe(true);
      expect(await bridgePass(ctx, "discord", "me", 60_000)).toBeNull();
      expect(await bridgePass(ctx, "sms", "me", 60_000)).toBeNull();
    } finally {
      delete process.env.PD_DISCORD_TOKEN_FILE;
    }
  });
});

/* Redacted ID ------------------------------------------------------------- */

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);

describe("redacted ID", () => {
  const signedIn = async (phone?: PhoneUploads) => {
    const c = client(createApp(ctx, { phone }));
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    const p = addPerson(ctx, { displayName: "Jane", jurisdiction: "AZ", consent: true });
    return { c, p };
  };
  const hasId = (id: string) => listPeople(ctx).find((x) => x.id === id)?.hasIdDocument;

  test("upload from the dashboard: images only, viewing is logged, and it can be deleted", async () => {
    const { c, p } = await signedIn();
    const raw = { "Content-Type": "image/jpeg" };
    expect(
      (await c.call("PUT", `/api/people/${p.id}/id-document`, new TextEncoder().encode("<svg/>"), raw)).status,
    ).toBe(400);
    expect((await c.call("PUT", `/api/people/${p.id}/id-document`, new Uint8Array(11 * 1024 * 1024), raw)).status).toBe(
      400,
    );
    expect((await c.call("PUT", `/api/people/${p.id}/id-document`, JPEG, raw)).status).toBe(200);
    expect(hasId(p.id)).toBe(true);
    // Replacing keeps only the newest.
    expect((await c.call("PUT", `/api/people/${p.id}/id-document`, PNG, raw)).status).toBe(200);
    const view = await c.call("GET", `/api/people/${p.id}/id-document`);
    expect(view.headers.get("content-type")).toBe("image/png");
    expect(view.headers.get("content-security-policy")).toBe("sandbox");
    expect(new Uint8Array(await view.arrayBuffer())).toEqual(PNG);
    expect(recentActivity(ctx, { limit: 50 }).some((e) => e.action === "person.id_document.view")).toBe(true);
    expect((await c.call("DELETE", `/api/people/${p.id}/id-document`)).status).toBe(200);
    expect(hasId(p.id)).toBe(false);
    expect((await c.call("GET", `/api/people/${p.id}/id-document`)).status).toBe(404);
  });

  test("phone links are off unless the server offers them", async () => {
    const { c, p } = await signedIn();
    expect(await c.json("GET", "/api/phone-upload")).toEqual({ available: false });
    expect((await c.json("POST", `/api/people/${p.id}/id-document/phone-link`, {})).error.code).toBe("phone_off");
  });

  test("a phone link takes one photo, with its code, and then closes", async () => {
    const phone = new PhoneUploads(ctx, { port: 0, hostname: "127.0.0.1", advertiseHost: "192.168.1.20" });
    const { c, p } = await signedIn(phone);
    try {
      expect(await c.json("GET", "/api/phone-upload")).toMatchObject({ available: true, host: "192.168.1.20" });
      expect(phone.listening).toBe(false);
      const link = await c.json("POST", `/api/people/${p.id}/id-document/phone-link`, {});
      expect(link.url).toStartWith("http://192.168.1.20:0/#");
      expect(phone.listening).toBe(true);
      const token = link.url.split("#")[1];

      const lan = phone.app();
      const send = (path: string, t: string, init: RequestInit = {}) =>
        lan.request(path, { ...init, headers: { "X-Upload-Token": t, ...init.headers } });
      expect((await send("/api/link", "wrong")).status).toBe(404);
      const page = await send("/api/link", token);
      expect(page.headers.get("content-security-policy")).toContain("form-action 'none'");
      expect(page.headers.get("cache-control")).toBe("no-store");
      // Another site can't call it, even with the code.
      expect((await send("/api/link", token, { headers: { "Sec-Fetch-Site": "cross-site" } })).status).toBe(403);
      expect((await send("/api/link", token)).status).toBe(200);
      expect(await (await send("/api/link", token)).json()).toMatchObject({ displayName: "Jane" });
      // Nothing else of the app is there.
      expect((await send("/api/people", token)).status).toBe(404);
      expect((await send("/api/upload", token, { method: "POST", body: "not an image" })).status).toBe(400);
      expect(hasId(p.id)).toBe(false);

      expect(await c.json("GET", `/api/phone-upload/${link.id}`)).toEqual({ state: "waiting" });
      expect((await send("/api/upload", token, { method: "POST", body: JPEG })).status).toBe(200);
      expect(hasId(p.id)).toBe(true);
      expect(await c.json("GET", `/api/phone-upload/${link.id}`)).toEqual({ state: "received" });
      expect(phone.listening).toBe(false);
      // Single use.
      expect((await send("/api/upload", token, { method: "POST", body: PNG })).status).toBe(404);
    } finally {
      phone.close();
    }
  });

  test("a phone can send the photo as taken, to be covered on the computer", async () => {
    const phone = new PhoneUploads(ctx, { port: 0, hostname: "127.0.0.1", advertiseHost: "192.168.1.20" });
    const { c, p } = await signedIn(phone);
    try {
      const lan = phone.app();
      const send = (t: string, body: Uint8Array) =>
        lan.request("/api/photo", { method: "POST", body, headers: { "X-Upload-Token": t } });
      const link = await c.json("POST", `/api/people/${p.id}/id-document/phone-link`, {});
      let token = link.url.split("#")[1];
      expect((await c.call("GET", `/api/phone-upload/${link.id}/photo`)).status).toBe(404);
      expect((await send(token, new TextEncoder().encode("%PDF-1.7"))).status).toBe(400);
      expect((await send(token, JPEG)).status).toBe(200);
      expect(phone.listening).toBe(false);
      // Nothing is saved: the photo waits, in memory, for the dashboard.
      expect(hasId(p.id)).toBe(false);
      expect(await c.json("GET", `/api/phone-upload/${link.id}`)).toEqual({ state: "photo" });
      const got = await c.call("GET", `/api/phone-upload/${link.id}/photo`);
      expect(got.headers.get("content-type")).toBe("image/jpeg");
      expect(got.headers.get("content-security-policy")).toBe("sandbox");
      expect(new Uint8Array(await got.arrayBuffer())).toEqual(JPEG);
      // Without a session it isn't there.
      expect((await client(createApp(ctx, { phone })).call("GET", `/api/phone-upload/${link.id}/photo`)).status).toBe(
        401,
      );
      // Single use, and closing forgets it.
      expect((await send(token, PNG)).status).toBe(404);
      expect((await c.call("DELETE", `/api/phone-upload/${link.id}`)).status).toBe(200);
      expect((await c.call("GET", `/api/phone-upload/${link.id}/photo`)).status).toBe(404);
      expect(await c.json("GET", `/api/phone-upload/${link.id}`)).toEqual({ state: "expired" });

      // Saving the covered ID forgets the photo that was waiting for it.
      const again = await c.json("POST", `/api/people/${p.id}/id-document/phone-link`, {});
      expect((await send(again.url.split("#")[1], JPEG)).status).toBe(200);
      const raw = { "Content-Type": "image/png" };
      expect((await c.call("PUT", `/api/people/${p.id}/id-document`, PNG, raw)).status).toBe(200);
      expect((await c.call("GET", `/api/phone-upload/${again.id}/photo`)).status).toBe(404);

      // A waiting photo is forgotten when its time is up.
      const t0 = Date.now();
      const timed = phone.open(p.id, undefined, t0);
      token = timed.url.split("#")[1];
      expect((await send(token, JPEG)).status).toBe(200);
      expect(phone.status(timed.id, Date.now() + 5 * 60_000).state).toBe("expired");
      expect(() => phone.photo(timed.id)).toThrow("That photo is gone");
    } finally {
      phone.close();
    }
  });

  test("a phone link closes after too many wrong codes, a cancel, or its time", async () => {
    const phone = new PhoneUploads(ctx, { port: 0, hostname: "127.0.0.1", advertiseHost: "192.168.1.20" });
    const { c, p } = await signedIn(phone);
    try {
      const lan = phone.app();
      let link = await c.json("POST", `/api/people/${p.id}/id-document/phone-link`, {});
      // Requests without a code (another page poking the port) don't use up the tries.
      for (let i = 0; i < 20; i++) await lan.request("/api/link");
      expect(await c.json("GET", `/api/phone-upload/${link.id}`)).toEqual({ state: "waiting" });
      const wrong = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
      for (let i = 0; i < 10; i++) await lan.request("/api/link", { headers: { "X-Upload-Token": wrong() } });
      expect(await c.json("GET", `/api/phone-upload/${link.id}`)).toEqual({ state: "expired" });
      expect(phone.listening).toBe(false);

      link = await c.json("POST", `/api/people/${p.id}/id-document/phone-link`, {});
      expect((await c.call("DELETE", `/api/phone-upload/${link.id}`)).status).toBe(200);
      expect(await c.json("GET", `/api/phone-upload/${link.id}`)).toEqual({ state: "expired" });
      const token = link.url.split("#")[1];
      expect((await lan.request("/api/link", { headers: { "X-Upload-Token": token } })).status).toBe(404);

      // A new link replaces the old one.
      const first = await c.json("POST", `/api/people/${p.id}/id-document/phone-link`, {});
      const second = await c.json("POST", `/api/people/${p.id}/id-document/phone-link`, { host: "pc.local" });
      expect(second.url).toStartWith("http://pc.local:0/#");
      expect(await c.json("GET", `/api/phone-upload/${first.id}`)).toEqual({ state: "expired" });
      expect((await c.json("POST", `/api/people/${p.id}/id-document/phone-link`, { host: "a b/c" })).error.code).toBe(
        "phone_bad_address",
      );

      const t0 = Date.now();
      const timed = phone.open(p.id, undefined, t0);
      expect(phone.status(timed.id, t0 + 10 * 60_000).state).toBe("expired");
    } finally {
      phone.close();
    }
  });

  test("inside a container the address isn't guessed", () => {
    const phone = new PhoneUploads(ctx, { inContainer: true });
    expect(phone.info()).toMatchObject({ host: null, container: true });
    const p = addPerson(ctx, { displayName: "Jane", jurisdiction: "AZ", consent: true });
    expect(() => phone.open(p.id)).toThrow("Enter this computer's address");
  });
});

describe("email page", () => {
  test("threads come blanked, a reveal is logged, and a reply goes through the stand-in sender", async () => {
    syncCatalogIfChanged(ctx);
    const p = addPerson(ctx, {
      displayName: "Jane",
      jurisdiction: "AZ",
      consent: true,
      identifiers: [{ kind: "name", value: "Jane Q Doe" }],
    });
    setOptOutEmail(ctx, p.id, "jane.optout@example.com");
    setMailbox(ctx, p.id, {
      host: "imap.gmail.com",
      port: 993,
      user: "jane",
      password: "pw",
      secure: true,
      send: { host: "smtp.gmail.com", port: 465, secure: true },
    });
    const sent: { to: string; text: string }[] = [];
    const c = client(
      createApp(ctx, {
        mail: {
          fetch: async () => [
            {
              id: "<1@testco.com>",
              from: "privacy@testco.com",
              to: ["jane.optout@example.com"],
              folder: "inbox",
              date: new Date(),
              subject: "About Jane Q Doe",
              text: "Is this Jane Q Doe?",
              dkimPass: ["testco.com"],
            },
          ],
          send: async (_box, mail) => void sent.push(mail),
        },
      }),
    );
    await c.call("POST", "/api/setup", { password: "correct horse battery" });
    expect(await c.json("POST", "/api/mail/check", {})).toMatchObject({ checked: 1, kept: 1, failed: [] });
    expect(await c.json("GET", "/api/mail/summary")).toEqual({
      threads: [{ personId: p.id, broker: "testco" }],
      unread: 1,
    });
    const page = await c.json("GET", "/api/mail");
    expect(page.threads[0].subject).not.toContain("Jane");
    expect(page.mailboxes[0]).toMatchObject({ personId: p.id, connected: true, sending: true });

    const before = ctx.db.select().from(schema.event).all().length;
    const full = await c.json("GET", `/api/mail/threads/${p.id}/testco?reveal=1`);
    expect(full.messages[0].body).toBe("Is this Jane Q Doe?");
    const logged = ctx.db.select().from(schema.event).all().slice(before);
    expect(logged.map((e) => e.action)).toContain("mail.reveal");

    expect(
      await c.json("POST", `/api/mail/threads/${p.id}/testco/reply`, { text: "Yes, please remove it." }),
    ).toMatchObject({
      sent: true,
    });
    expect(sent).toMatchObject([{ to: "privacy@testco.com", text: "Yes, please remove it." }]);
    expect((await c.call("GET", `/api/mail/threads/${p.id}/nosuch`)).status).toBe(404);
  });
});

describe("one-time steps, coverage and the password check", () => {
  const signedIn = async (app = createApp(ctx)) => {
    await setPassword(ctx, "correct horse battery");
    const c = client(app);
    await c.call("POST", "/api/login", { password: "correct horse battery" });
    return c;
  };
  const jane = () => addPerson(ctx, { displayName: "Jane", jurisdiction: "AZ", consent: true }).id;

  test("lists the steps, keeps what's theirs, and ticks one off", async () => {
    const c = await signedIn();
    const id = jane();
    const set = await c.json("PUT", `/api/people/${id}/once-steps/accounts`, { carriers: ["att"] });
    expect(set.accounts.carriers).toEqual(["att"]);
    const step = encodeURIComponent("carrier:att:call-records");
    await c.json("PUT", `/api/people/${id}/once-steps/${step}`, { mark: "done" });
    const { steps } = await c.json("GET", `/api/people/${id}/once-steps`);
    expect(steps.find((s: { id: string }) => s.id === "carrier:att:call-records").state).toBe("done");
    expect((await c.call("PUT", `/api/people/${id}/once-steps/${step}`, { mark: "later" })).status).toBe(400);
    expect((await c.call("PUT", `/api/people/${id}/once-steps/nope`, { mark: "done" })).status).toBe(404);
  });

  test("gives coverage, leftover links and the report to share", async () => {
    const c = await signedIn();
    const id = jane();
    syncCatalogIfChanged(ctx);
    expect((await c.json("GET", "/api/coverage/AZ")).brokers.names).toEqual(["TestCo"]);
    expect((await c.json("GET", "/api/coverage")).length).toBe(51);
    expect((await c.json("GET", `/api/people/${id}/search-leftovers`)).pages).toEqual([]);
    expect((await c.json("GET", `/api/people/${id}/report/shareable`)).report.totals.listings).toBe(0);
    const text = await (await c.call("GET", `/api/people/${id}/report/shareable?format=text`)).text();
    expect(text).toStartWith("Data broker removals");
  });

  test("a password check returns only a count, keeps nothing, and slows down after many", async () => {
    let asked = 0;
    const passwordFetch = (async () => {
      asked++;
      return new Response(`${"0".repeat(35)}:0`);
    }) as unknown as typeof fetch;
    const c = await signedIn(createApp(ctx, { passwordFetch }));
    expect(await c.json("POST", "/api/password-check", { password: "not-a-real-password" })).toEqual({ count: 0 });
    for (let i = 0; i < 25; i++) await c.call("POST", "/api/password-check", { password: "not-a-real-password" });
    const refused = await c.call("POST", "/api/password-check", { password: "not-a-real-password" });
    expect(await refused.json()).toMatchObject({ error: { code: "too_many_checks" } });
    expect(asked).toBe(20);
    expect(JSON.stringify(recentActivity(ctx))).not.toContain("not-a-real-password");
  });
});

describe("the one switch", () => {
  test("turning it on starts a check now; companies, requests and phrases are there to look at", async () => {
    await setPassword(ctx, "correct horse battery");
    let runs = 0;
    const app = createApp(ctx, {
      runNow: async () => {
        runs++;
        return { started: true };
      },
    });
    const c = client(app);
    expect((await c.call("GET", "/api/autopilot")).status).toBe(401);
    await c.call("POST", "/api/login", { password: "correct horse battery" });
    const { id } = addPerson(ctx, { displayName: "Jane", jurisdiction: "AZ", consent: true });
    expect(await c.json("GET", "/api/autopilot")).toMatchObject({ state: "unset" });
    expect(runs).toBe(0);
    expect(await c.json("PUT", "/api/autopilot", { on: true })).toMatchObject({
      state: "on",
      people: [{ personId: id, gaps: ["no_inbox"] }],
    });
    expect(runs).toBe(1);
    expect(await c.json("PUT", "/api/autopilot", { on: false })).toMatchObject({ state: "off" });
    expect(runs).toBe(1);

    const list = await c.json("GET", "/api/companies");
    expect(list.companies.length).toBe(list.total);
    expect(await c.json("PUT", "/api/companies/choice", { registeredOnly: true })).toMatchObject({
      registeredOnly: true,
      skipKinds: ["work-contacts"],
    });
    expect(await c.json("GET", "/api/cases")).toEqual({ cases: [], counts: { total: 0, by: {} } });
    expect((await c.call("GET", "/api/cases/nope")).status).toBe(404);
    expect((await c.json("GET", "/api/letters/blank/AZ")).text).toContain("[your full name]");
    const phrase = "sent to the great shredder";
    expect((await c.json("POST", "/api/reply-rules", { meaning: "done", phrase })).rules).toHaveLength(1);
    expect((await c.json("DELETE", "/api/reply-rules", { phrase })).rules).toHaveLength(0);
  });
});
