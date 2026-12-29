// Presses through the monthly message's screens and takes the pictures. Usage: bun shoot.ts <repo with playwright> <out>
const [repo, out] = process.argv.slice(2) as [string, string];
const { chromium } = await import(`${repo}/node_modules/playwright/index.mjs`);
const { mkdirSync } = await import("node:fs");
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const problems: string[] = [];
const look = { viewport: { width: 1280, height: 900 }, timezoneId: "America/Phoenix", locale: "en-US", colorScheme: "light" as const, reducedMotion: "reduce" as const };

async function open(port: number, over = {}) {
  const c = await browser.newContext({ ...look, ...over, baseURL: `http://localhost:${port}` });
  const headers = { "X-Broker-Break": "1", "Content-Type": "application/json" };
  const data = { password: "correct horse battery" };
  const first = await c.request.post("/api/setup", { headers, data });
  if (!first.ok()) await c.request.post("/api/login", { headers, data });
  const p = await c.newPage();
  p.on("pageerror", (e: Error) => problems.push(`${port}: ${e.message}`));
  p.on("console", (m: any) => m.type() === "error" && problems.push(`${port}: ${m.text()}`));
  return p;
}
async function go(p: any, path: string) {
  await p.goto(path);
  await p.waitForLoadState("networkidle");
  await p.waitForTimeout(400);
}
const shot = (l: any, name: string, o = {}) => l.screenshot({ path: `${out}/${name}.png`, ...o });
/** The settings card is taller than the window: a taller window keeps the sticky header off it. */
async function shotCard(p: any, name: string) {
  const size = p.viewportSize();
  await p.setViewportSize({ width: size.width, height: 2600 });
  await p.waitForTimeout(300);
  await shot(p.locator("#run"), name);
  await p.setViewportSize(size);
}
const [BEFORE, FRESH, SENT, FAILED] = [4401, 4402, 4403, 4404];
const steps: [string, () => Promise<void>][] = [];
const step = (name: string, run: () => Promise<void>) => steps.push([name, run]);

for (const [port, tail] of [[BEFORE, "-before"], [FRESH, ""]] as const) {
  step(`plain${tail}`, async () => {
    const p = await open(port);
    await go(p, "/settings");
    await shotCard(p, `settings-off${tail}`);
    await go(p, "/messages");
    await shot(p, `messages-off${tail}`);
    await go(p, "/?setup=run");
    const last = p.getByRole("dialog").getByText(tail ? "Ask me to pass bot checks" : "Send me the results once a month");
    await last.scrollIntoViewIfNeeded();
    await p.waitForTimeout(300);
    await shot(p, `wizard${tail}`);
    await go(p, "/");
    await shot(p, `overview${tail}`);
  });
}
step("turn it on", async () => {
  const p = await open(FRESH);
  await go(p, "/settings");
  const card = p.locator("#run");
  await card.getByLabel("Send me the results once a month").selectOption("email");
  await card.getByLabel("Email it to").fill("jane@example.com");
  await shotCard(p, "settings-email");
  await card.getByRole("button", { name: "Save" }).click();
  await card.getByText(/The next one goes out on/).waitFor();
  await card.getByRole("button", { name: "Send a test" }).click();
  await card.getByText("Sent. Check that it arrived.").waitFor();
  await card.getByText("What it would say today").click();
  await card.getByText(/still running/).last().waitFor();
  await p.waitForTimeout(400);
  await shotCard(p, "settings-on");
  // Turned off again, it stops.
  await card.getByLabel("Send me the results once a month").selectOption("off");
  await card.getByRole("button", { name: "Send a test" }).waitFor({ state: "detached" });
});
step("sent", async () => {
  const p = await open(SENT);
  await go(p, "/messages");
  await shot(p, "messages-sent");
  const dark = await open(SENT, { colorScheme: "dark" });
  await go(dark, "/settings");
  await dark.locator("#run").getByText("What it would say today").click();
  await dark.waitForTimeout(500);
  await shotCard(dark, "settings-dark");
});
step("failed", async () => {
  const p = await open(FAILED);
  await go(p, "/");
  await shot(p, "overview-failed");
  await go(p, "/messages");
  await shot(p, "messages-failed");
  await go(p, "/settings");
  await shotCard(p, "settings-failed");
  await p.locator("#run").getByRole("button", { name: "Try now" }).click();
  await p.waitForTimeout(800);
  await p.locator("#run").getByText("didn't go out").waitFor();
  const phone = await open(FAILED, { viewport: { width: 390, height: 844 } });
  await go(phone, "/settings");
  await shotCard(phone, "settings-phone");
});
for (const [name, run] of steps) {
  try { await run(); console.log("ok", name); } catch (e) { problems.push(`${name}: ${(e as Error).message}`); }
}
await browser.close();
await Bun.write(`${out}/problems.txt`, problems.join("\n"));
console.log(problems.join("\n") || "no problems");
