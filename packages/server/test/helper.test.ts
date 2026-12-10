import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, initialize, openContext, type UpdateInfo } from "@broker-break/core";
import { createApp } from "../src/app";
import { setPassword } from "../src/auth";

let root: string;
let ctx: Context;
const TOKEN = "f".repeat(64);
const HASH = new Bun.CryptoHasher("sha256").update(TOKEN).digest("hex");

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "pd-helper-"));
  const paths = { dataDir: join(root, "data"), keyFile: join(root, "vault.key") };
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "dashboard");
  await setPassword(ctx, "a long enough password");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const update: UpdateInfo = {
  current: null,
  latest: { sha: "c".repeat(40), title: "New (#2)", date: "2026-12-09T00:00:00Z", url: "https://example.org" },
  behind: null,
  changes: [],
  checkedAt: "2026-12-10T00:00:00Z",
};

function setup() {
  let checks = 0;
  const app = createApp(ctx, {
    helperTokenHash: HASH,
    externalAgent: {
      config: (composeFile) => ({
        mcpServers: { "broker-break": { command: "docker", args: composeFile ? ["-f", composeFile] : [] } },
        allowTools: { "broker-break": ["next_job"] },
        codex: [],
        prompt: "Work through due jobs.",
      }),
      instructions: () => "# Instructions",
    },
    checkForUpdate: async () => {
      checks++;
      return update;
    },
  });
  let cookie = "";
  const call = async (method: string, path: string, body?: string, headers: Record<string, string> = {}) => {
    const res = await app.request(path, {
      method,
      headers: {
        Host: "127.0.0.1:4321",
        ...(method !== "GET" ? { "X-Broker-Break": "1", "Content-Type": "application/json" } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      },
      ...(body ? { body } : {}),
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0]!;
    return res;
  };
  const helper = (path: string, body: string, type = "application/json") =>
    call("POST", `/helper/${path}`, body, { Authorization: `Bearer ${TOKEN}`, "Content-Type": type });
  return { call, helper, checks: () => checks };
}

test("the helper needs its token, and gets the job a person asked for", async () => {
  const { call, helper } = setup();
  const checkIn = JSON.stringify({ os: "mac", version: "1" });
  expect((await call("POST", "/helper/check-in", checkIn)).status).toBe(401);
  expect((await call("POST", "/helper/check-in", checkIn, { Authorization: "Bearer nope" })).status).toBe(401);
  expect(await (await helper("check-in", checkIn)).json()).toEqual({ job: null });

  // The dashboard's side needs a session.
  expect((await call("POST", "/api/helper/jobs", JSON.stringify({ action: "update" }))).status).toBe(401);
  await call("POST", "/api/login", JSON.stringify({ password: "a long enough password" }));
  expect(await (await call("GET", "/api/helper")).json()).toMatchObject({ connected: true, os: "mac" });
  expect((await call("POST", "/api/helper/jobs", JSON.stringify({ action: "rm -rf" }))).status).toBe(400);
  const job = (await (await call("POST", "/api/helper/jobs", JSON.stringify({ action: "update" }))).json()) as {
    id: string;
  };

  expect(await (await helper("check-in", checkIn)).json()).toEqual({ job: { id: job.id, action: "update" } });
  expect((await helper(`jobs/${job.id}?state=bogus`, "x", "text/plain")).status).toBe(400);
  expect((await helper(`jobs/${job.id}?state=done`, "==> Done", "text/plain")).status).toBe(200);
  expect(((await (await call("GET", "/api/helper")).json()) as { job: unknown }).job).toMatchObject({
    state: "done",
    log: "==> Done",
  });
});

test("updates are asked of GitHub once an hour, or when asked again", async () => {
  const { call, checks } = setup();
  await call("POST", "/api/login", JSON.stringify({ password: "a long enough password" }));
  const first = await (await call("GET", "/api/updates")).json();
  expect(first).toMatchObject({ installed: null, update: { behind: null }, error: null });
  await call("GET", "/api/updates");
  expect(checks()).toBe(1);
  await call("GET", "/api/updates?refresh=1");
  expect(checks()).toBe(2);
});

test("the setup file downloads", async () => {
  const { call } = setup();
  await call("POST", "/api/login", JSON.stringify({ password: "a long enough password" }));
  const mac = await call("GET", "/api/helper/setup/mac");
  expect(mac.headers.get("content-disposition")).toContain("Set up Broker Break helper.zip");
  expect((await call("GET", "/api/helper/setup/amiga")).status).toBe(404);
});

test("the recovery code needs the password again", async () => {
  const { call } = setup();
  await call("POST", "/api/login", JSON.stringify({ password: "a long enough password" }));
  expect((await call("POST", "/api/recovery-code", JSON.stringify({ password: "wrong one, though long" }))).ok).toBe(
    false,
  );
  const ok = (await (
    await call("POST", "/api/recovery-code", JSON.stringify({ password: "a long enough password" }))
  ).json()) as { recoveryCode: string };
  expect(ok.recoveryCode.length).toBeGreaterThan(20);
});

test("restore needs a way to restart", async () => {
  const { call } = setup();
  await call("POST", "/api/login", JSON.stringify({ password: "a long enough password" }));
  const res = await call("POST", "/api/backup/restore", "x", { "Content-Type": "application/octet-stream" });
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe("no_restart");
});

test("an agent's settings name the folder the helper reports", async () => {
  const { call, helper } = setup();
  await call("POST", "/api/login", JSON.stringify({ password: "a long enough password" }));
  expect(await (await call("GET", "/api/agent/external")).json()).toMatchObject({ composeFile: null });
  await helper("check-in", JSON.stringify({ os: "windows", version: "2", dir: "C:\\Users\\Jo\\broker-break" }));
  expect(await (await call("GET", "/api/agent/external")).json()).toMatchObject({
    composeFile: "C:\\Users\\Jo\\broker-break\\compose.yaml",
    mcpServers: { "broker-break": { args: ["-f", "C:\\Users\\Jo\\broker-break\\compose.yaml"] } },
  });
  // Control characters aren't a folder name.
  expect((await helper("check-in", JSON.stringify({ os: "mac", version: "2", dir: "/a\nb" }))).status).toBe(400);
  const file = await call("GET", "/api/agent/external/instructions");
  expect(file.headers.get("content-disposition")).toContain("broker-break-agent.md");
  expect(await file.text()).toBe("# Instructions");
});

test("a new key file goes to the helper only, after the password is typed again", async () => {
  const { call, helper } = setup();
  await call("POST", "/api/login", JSON.stringify({ password: "a long enough password" }));
  await helper("check-in", JSON.stringify({ os: "mac", version: "3" }));
  const passphrase = "correct horse battery staple";
  const refused = await call("PUT", "/api/vault", JSON.stringify({ passphrase, password: "not my password" }));
  expect(refused.status).toBe(400);
  const res = await call("PUT", "/api/vault", JSON.stringify({ passphrase, password: "a long enough password" }));
  expect(res.status).toBe(200);
  const job = (await res.json()) as { id: string; plan?: string };
  expect(job.plan).toBeUndefined();
  expect(await (await call("GET", "/api/helper")).text()).not.toContain("pd-locked-key");
  await helper("check-in", JSON.stringify({ os: "mac", version: "3" }));
  const plan = await (await helper(`jobs/${job.id}/plan`, "", "text/plain")).text();
  expect(plan.startsWith("key pd-locked-key.v1:")).toBe(true);
});
