import { afterEach, beforeEach, expect, test } from "bun:test";
import { type Context, initialize, openContext } from "../src/context";
import { helperCheckIn, helperStatus, requestHelperJob, requestHostAgentRun } from "../src/helper";
import { currentHostSettings, hostPlan } from "../src/host-settings";
import { tempPaths } from "./helpers";

const env = { PD_COMPOSE_PROFILES: "discord", PD_PHONE_HOST: "", PD_DASHBOARD_PORT: "4321", PD_PHONE_PORT: "4322" };

test("reads what Compose set", () => {
  expect(currentHostSettings(env)).toEqual({ captchaModel: false, phone: false, dashboardPort: 4321, phonePort: 4322 });
  expect(
    currentHostSettings({ PD_COMPOSE_PROFILES: "captcha-model,discord", PD_PHONE_HOST: "192.168.1.5" }),
  ).toMatchObject({ captchaModel: true, phone: true, dashboardPort: 4321 });
});

test("a plan keeps other profiles and asks the helper for the address", () => {
  const { plan } = hostPlan({ captchaModel: true, phone: true }, env);
  expect(plan.split("\n")).toEqual([
    "env COMPOSE_PROFILES=discord,captcha-model",
    "env PD_PHONE_BIND=0.0.0.0",
    "env PD_PHONE_HOST=@lan",
    "env PD_PHONE_ASKED=1",
    "env PD_DASHBOARD_PORT=4321",
    "env PD_PHONE_PORT=4322",
    "",
  ]);
  const off = hostPlan({ captchaModel: false }, { ...env, PD_COMPOSE_PROFILES: "captcha-model" }).plan;
  expect(off).toContain("env COMPOSE_PROFILES=\n");
  expect(off).toContain("stop ollama");
});

test("ports are checked", () => {
  expect(() => hostPlan({ dashboardPort: 80 }, env)).toThrow("1024");
  expect(() => hostPlan({ dashboardPort: 4322 }, env)).toThrow("different");
  expect(hostPlan({ dashboardPort: 8080 }, env).plan).toContain("PD_DASHBOARD_PORT=8080");
});

let paths: ReturnType<typeof tempPaths>;
let ctx: Context;
beforeEach(async () => {
  paths = tempPaths();
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "scheduler");
});
afterEach(() => paths.cleanup());

test("the scheduler asks the helper for a host run only when it's free", () => {
  const t0 = new Date("2026-12-10T10:00:00Z");
  expect(requestHostAgentRun(ctx, t0)).toBeNull();
  helperCheckIn(ctx, { os: "mac", version: "2" }, t0);
  const job = requestHostAgentRun(ctx, new Date(t0.getTime() + 1000));
  expect(job).toMatchObject({ action: "agent-run", by: "scheduler" });
  expect(requestHostAgentRun(ctx, new Date(t0.getTime() + 2000))).toBeNull();
  expect(helperStatus(ctx, new Date(t0.getTime() + 3000)).job?.action).toBe("agent-run");
});

test("an older helper isn't asked for what it can't do, and agents can't start host runs", async () => {
  const t0 = new Date("2026-12-10T10:00:00Z");
  helperCheckIn(ctx, { os: "mac", version: "1" }, t0);
  expect(helperStatus(ctx, t0).outdated).toBe(true);
  expect(requestHostAgentRun(ctx, t0)).toBeNull();
  const person = await openContext(paths, "dashboard");
  expect(() => requestHelperJob(person, "restart", t0)).toThrow("older version");
  // Updating is what brings the newer helper, so that one still works.
  expect(requestHelperJob(person, "update", t0).action).toBe("update");
  const agent = await openContext(paths, "claude-code");
  expect(() => requestHostAgentRun(agent, t0)).toThrow("Only a person");
});
