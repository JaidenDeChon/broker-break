import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addPerson,
  type Context,
  createBackup,
  initialize,
  nextJob,
  openContext,
  reportJob,
  restoreBackup,
  type ScanJob,
} from "@broker-break/core";
import { quietMonitoring } from "../../core/test/helpers";
import { createApp } from "../src/app";
import { Sessions, setPassword } from "../src/auth";
import { startScheduler, tick } from "../src/scheduler";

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
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0]!;
    return res;
  };
  return {
    call,
    // biome-ignore lint/suspicious/noExplicitAny: test responses are checked field by field
    json: async (method: string, path: string, body?: unknown): Promise<any> => (await call(method, path, body)).json(),
  };
}

describe("dashboard API", () => {
  test("first run: set a password, then everything needs the session", async () => {
    const c = client();
    expect(await c.json("GET", "/api/session")).toEqual({ signedIn: false, needsPassword: true });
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

  test("wrong passwords lock sign-in after five tries, even sent at once", async () => {
    await setPassword({ ...ctx, actor: "cli" }, "correct horse battery");
    const s = new Sessions(ctx);
    const tries = await Promise.allSettled(Array.from({ length: 7 }, () => s.login("wrong password!")));
    const codes = tries.map((t) => (t.status === "rejected" ? (t.reason as { code: string }).code : "ok"));
    expect(codes.filter((c) => c === "bad_password")).toHaveLength(5);
    expect(codes.filter((c) => c === "locked")).toHaveLength(2);
    await expect(s.login("correct horse battery")).rejects.toThrow("Too many tries");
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
});
