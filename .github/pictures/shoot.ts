const [repo, out] = process.argv.slice(2) as [string, string];
const { chromium } = await import(`${repo}/node_modules/patchright-core/index.mjs`);
const { mkdirSync } = await import("node:fs");
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM });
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
async function go(p: any, path: string) { await p.goto(path); await p.waitForLoadState("load"); await p.waitForTimeout(1500); }
async function card(p: any, sel: string, name: string) {
  const size = p.viewportSize();
  await p.setViewportSize({ width: size.width, height: 3000 }); await p.waitForTimeout(400);
  await p.locator(sel).screenshot({ path: `${out}/${name}.png` });
  await p.setViewportSize(size);
}
const expect = (ok: boolean, what: string) => { console.log(ok ? "  ok" : "  NOT OK", what); if (!ok) problems.push(what); };
const step = async (name: string, f: () => Promise<void>) => { try { await f(); console.log("ok", name); } catch (e) { problems.push(`${name}: ${(e as Error).message}`); } };
for (const [port, tail] of [[4401, "-before"], [4402, ""]] as const) {
  await step(`screens${tail}`, async () => {
    const p = await open(port);
    await go(p, "/settings");
    await card(p, "#browser", `browser${tail}`);
    const id = await (await p.request.get("/demo/run")).text();
    await go(p, "/runs");
    await p.screenshot({ path: `${out}/runs${tail}.png` });
    await go(p, `/runs/${id}`);
    await p.screenshot({ path: `${out}/run${tail}.png`, fullPage: true });
    await p.getByRole("button", { name: /Whitepages/ }).last().click();
    await p.waitForTimeout(600);
    await p.screenshot({ path: `${out}/log${tail}.png`, fullPage: true, clip: undefined });
    const phone = await open(port, { viewport: { width: 390, height: 844 } });
    await go(phone, "/settings");
    await card(phone, "#browser", `phone${tail}`);
  });
}
await step("the setting", async () => {
  const p = await open(4402);
  await go(p, "/settings");
  const box = p.getByRole("checkbox", { name: "Watch an ad when a site insists", exact: true });
  expect(!(await box.isChecked()), "off by default");
  expect((await box.getAttribute("aria-describedby")) !== null, "described by its help");
  await box.focus(); await p.keyboard.press("Space"); await p.waitForTimeout(1000);
  expect(await box.isChecked(), "turned on from the keyboard");
  await go(p, "/settings");
  expect(await box.isChecked(), "still on after a reload");
  await card(p, "#browser", "browser-on");
  const dark = await open(4402, { colorScheme: "dark" });
  await go(dark, "/settings");
  await card(dark, "#browser", "browser-dark");
});
await browser.close();
await Bun.write(`${out}/problems.txt`, problems.join("\n"));
console.log(problems.join("\n") || "no problems");
// v2
