import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialize, lockKey, openContext, readKey, toRecoveryCode } from "@broker-break/core";
import { createUnlockApp } from "../src/unlock";

let root: string;
afterEach(() => rmSync(root, { recursive: true, force: true }));
const PASS = "correct horse battery staple";
const TOKEN = "f".repeat(64);
const HASH = new Bun.CryptoHasher("sha256").update(TOKEN).digest("hex");

async function locked() {
  root = mkdtempSync(join(tmpdir(), "pd-unlock-"));
  const paths = {
    dataDir: join(root, "data"),
    keyFile: join(root, "vault.key"),
    unlockedKeyFile: join(root, "run", "vault.key"),
  };
  await initialize(paths, { actor: "test" });
  const key = readKey(paths);
  writeFileSync(paths.keyFile, lockKey(key, PASS));
  const app = createUnlockApp(paths, { wrongDelayMs: 0, helperTokenHash: HASH });
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method,
      headers: { Host: "localhost:4321", "X-Broker-Break": "1", "Content-Type": "application/json", ...headers },
      ...(body ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    });
  return { app, paths, key, call };
}

test("after a start in passphrase mode, the dashboard asks for the passphrase and nothing else answers", async () => {
  const { paths, call } = await locked();
  expect(await (await call("GET", "/api/session")).json()).toMatchObject({ locked: true, signedIn: false });
  expect((await call("GET", "/api/people")).status).toBe(423);
  expect((await call("GET", "/api/session", undefined, { Host: "evil.example" })).status).toBe(421);
  expect((await call("POST", "/api/unlock", { passphrase: PASS }, { "X-Broker-Break": "" })).status).toBe(403);

  const wrong = await call("POST", "/api/unlock", { passphrase: "not the passphrase" });
  expect(wrong.status).toBe(400);
  expect(await wrong.json()).toMatchObject({ error: { code: "wrong_passphrase", field: "passphrase" } });
  expect(existsSync(paths.unlockedKeyFile)).toBe(false);

  expect((await call("POST", "/api/unlock", { passphrase: PASS })).status).toBe(200);
  await openContext(paths, "dashboard");
});

test("the recovery code unlocks too", async () => {
  const { paths, key, call } = await locked();
  const bad = await call("POST", "/api/unlock", { recoveryCode: "nope" });
  expect(await bad.json()).toMatchObject({ error: { field: "recoveryCode" } });
  expect((await call("POST", "/api/unlock", { recoveryCode: toRecoveryCode(key) })).status).toBe(200);
  await openContext(paths, "dashboard");
});

test("the helper's report on a job that restarted the app is kept for it", async () => {
  const { app, call } = await locked();
  const helper = (path: string, body: string, token = TOKEN) =>
    call("POST", `/helper/${path}`, body, { Authorization: `Bearer ${token}`, "Content-Type": "text/plain" });
  expect((await helper("jobs/j1?state=done", "Saved.", "wrong")).status).toBe(401);
  expect(await (await helper("check-in", "{}")).json()).toEqual({ job: null });
  expect((await helper("jobs/j1?state=done", "Saved the new key file.")).status).toBe(200);
  expect(app.held()).toEqual({ id: "j1", state: "done", log: "Saved the new key file." });
});
