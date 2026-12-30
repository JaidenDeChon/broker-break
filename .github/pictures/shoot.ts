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
/** Everything the page's live regions say from now on, as a screen reader would be told: only changes to regions that were already there. */
const listen = (p: any) => p.evaluate(() => {
  const w = window as any; w.said = [];
  const known = new WeakSet(document.querySelectorAll("[role=status],[aria-live],[role=alert]"));
  new MutationObserver((ms) => {
    const hit = new Set<Element>();
    for (const m of ms) {
      const el = (m.target instanceof Element ? m.target : m.target.parentElement)?.closest("[role=status],[aria-live],[role=alert]");
      if (el && known.has(el)) hit.add(el);
      for (const a of m.addedNodes) if (a instanceof Element) for (const x of [a, ...a.querySelectorAll("[role=alert]")]) if (x.getAttribute("role") === "alert") hit.add(x);
    }
    for (const el of hit) if (el.textContent?.trim()) w.said.push(el.textContent.trim());
    document.querySelectorAll("[role=status],[aria-live]").forEach((e) => known.add(e));
  }).observe(document.body, { subtree: true, childList: true, characterData: true });
});
const said = (p: any): Promise<string[]> => p.evaluate(() => (window as any).said.splice(0));
const focus = (p: any): Promise<string> => p.evaluate(() => { const e = document.activeElement!; return `${e.tagName} ${(e.textContent ?? "").trim().slice(0, 60)}`; });
const expect = (ok: boolean, what: string) => { console.log(ok ? "  ok" : "  NOT OK", what); if (!ok) problems.push(what); };
const shot = (l: any, name: string, o = {}) => l.screenshot({ path: `${out}/${name}.png`, ...o });
/** The settings card is taller than the window: a taller window keeps the sticky header off it. */
async function shotCard(p: any, name: string) {
  const size = p.viewportSize();
  await p.setViewportSize({ width: size.width, height: 2600 });
  await p.waitForTimeout(300);
  await shot(p.locator("#run"), name);
  await p.setViewportSize(size);
}
const [BEFORE, FRESH, SENT, FAILED, STUCK, PAUSE, ALONE] = [4401, 4402, 4403, 4404, 4405, 4406, 4407];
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
  await listen(p);
  await card.getByLabel("Send me the results once a month").selectOption("email");
  await p.waitForTimeout(300);
  const first = await said(p);
  expect(first.length === 1 && /not on yet/.test(first[0]!), `says it isn't on yet: ${JSON.stringify(first)}`);
  await card.getByLabel("Email it to").fill("jane@example.com");
  await shotCard(p, "settings-email");
  await card.getByRole("button", { name: "Save" }).click();
  await card.getByText(/The next one goes out by email/).waitFor();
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
  await p.locator("#run").getByText("still didn't go out").waitFor();
  const phone = await open(FAILED, { viewport: { width: 390, height: 844 } });
  await go(phone, "/settings");
  await shotCard(phone, "settings-phone");
});
step("keyboard and screen reader", async () => {
  const p = await open(FRESH);
  await go(p, "/settings");
  await listen(p);
  const card = p.locator("#run");
  const select = card.getByLabel("Send me the results once a month");
  await select.focus();
  await select.selectOption("email");
  await p.waitForTimeout(500);
  await said(p);
  expect(/^SELECT/.test(await focus(p)), "the select keeps focus");
  const field = card.getByLabel("Email it to");
  await field.fill("jane@example.com");
  await card.getByRole("button", { name: "Save" }).focus();
  await p.keyboard.press("Enter");
  await p.waitForTimeout(800);
  let heard = await said(p);
  expect(heard.filter((t) => /^✓ Saved\.$/.test(t)).length === 1, `says it's saved, once: ${JSON.stringify(heard)}`);
  expect(/^BUTTON Save/.test(await focus(p)), `Save keeps focus: ${await focus(p)}`);
  await field.fill("sam@example.com");
  await field.press("Enter");
  await p.waitForTimeout(800);
  heard = await said(p);
  expect(heard.filter((t) => /^✓ Saved/.test(t)).length === 1, `a new address is confirmed: ${JSON.stringify(heard)}`);
  await card.getByRole("button", { name: "Send a test" }).focus();
  await p.keyboard.press("Enter");
  await p.keyboard.press("Enter");
  await p.waitForTimeout(2200);
  heard = await said(p);
  expect(heard.filter((t) => /Check that it arrived/.test(t)).length === 1, `the test is confirmed once: ${JSON.stringify(heard)}`);
  expect(/^BUTTON\s+Send a test/.test(await focus(p)), "Send a test keeps focus");
  await select.focus();
  await select.selectOption("off");
  await p.waitForTimeout(800);
  heard = await said(p);
  expect(heard.join() === 'Saving...,✓ Saved.', `turning it off is confirmed: ${JSON.stringify(heard)}`);
  expect(/^SELECT/.test(await focus(p)), "the select keeps focus when turned off");
  await select.selectOption("email");
  await p.waitForTimeout(600);
  await field.fill("Sam@Example.com");
  await field.press("Enter");
  await p.waitForTimeout(800);
  expect((await field.inputValue()) === "sam@example.com" && (await card.getByText("✓ Saved.").isVisible()), "an address saved tidied up shows as saved");
  await field.fill("other@example.com");
  expect(!(await card.getByText("✓ Saved.").isVisible()), "Saved goes once another address is typed");
  await card.getByRole("button", { name: "Send a test" }).click();
  await card.getByText(/Sent to the saved address/).waitFor();
});
step("try now", async () => {
  const p = await open(FAILED);
  const tryNow = p.getByRole("button", { name: "Try now" });
  const press = async () => { await tryNow.focus(); await p.keyboard.press("Enter"); };
  for (const path of ["/", "/messages", "/settings"]) {
    await go(p, path);
    await listen(p);
    await press();
    await p.waitForTimeout(300);
    expect(/^BUTTON\s+Try now/.test(await focus(p)), `${path} Try now keeps focus while sending`);
    if (path === "/messages") {
      // Someone else looking just then: it's on its way, not failed.
      const other = await open(FAILED);
      await other.goto("/messages");
      await other.getByText("Sending", { exact: true }).waitFor();
      expect((await other.getByText(/stopped while|Not sent/).count()) === 0, "another window doesn't call it failed while it's going out");
      await other.getByText("Not sent").waitFor();
      expect(true, "and hears how it ended by itself");
      await other.close();
    }
    await p.getByText(/still didn't go out/).first().waitFor();
    await p.waitForTimeout(400);
    const heard = await said(p);
    expect(heard.length === 2 && /^Sending your monthly results/.test(heard[0]!) && /still didn't go out/.test(heard[1]!), `${path} says it's sending, then that it failed, once each: ${JSON.stringify(heard)}`);
    expect(/^BUTTON\s+Try now/.test(await focus(p)), `${path} Try now keeps focus`);
    if (path === "/") await shot(p, "overview-tried");
  }
  const select = p.locator("#run").getByLabel("Send me the results once a month");
  await p.setViewportSize({ width: 320, height: 900 });
  for (const path of ["/", "/messages", "/settings"]) {
    await go(p, path);
    const wide = await tryNow.evaluate((b: HTMLElement) => {
      const box = b.closest("[tabindex='-1']")!;
      return box.scrollWidth > box.clientWidth || box.getBoundingClientRect().right > innerWidth;
    });
    expect(!wide, `${path} the notice fits 320px`);
  }
  await p.setViewportSize(look.viewport);
  await p.request.get("/demo/mail-works");
  await go(p, "/messages");
  await listen(p);
  await press();
  await p.getByText(/went out\./).waitFor();
  await p.waitForTimeout(500);
  const heard = await said(p);
  expect(heard.length === 2 && /went out\./.test(heard[1]!), `says it went out, once: ${JSON.stringify(heard)}`);
  expect(/^DIV Your monthly results/.test(await focus(p)), `focus stays at the notice: ${await focus(p)}`);
  await shot(p, "messages-went");
  await go(p, "/settings");
  expect((await p.locator("#run").getByText(/went out\./).count()) === 0, "a later visit doesn't bring it up again");
  await select.waitFor();
});
step("turned off in another window", async () => {
  const p = await open(PAUSE);
  await go(p, "/");
  const other = await open(PAUSE);
  const headers = { "X-Broker-Break": "1", "Content-Type": "application/json" };
  await other.request.put("/api/autopilot", { headers, data: { on: false } });
  await listen(p);
  await p.getByRole("button", { name: "Try now" }).focus();
  await p.keyboard.press("Enter");
  await p.waitForTimeout(900);
  const heard = await said(p);
  expect(heard.some((t) => /Nothing goes out while the Agent is off/.test(t)), `says why nothing went: ${JSON.stringify(heard)}`);
  expect(/^DIV Nothing goes out/.test(await focus(p)), `focus stays at the notice: ${await focus(p)}`);
});
step("sent by itself while someone reads", async () => {
  const p = await open(ALONE);
  await go(p, "/");
  await p.getByText(/didn't go out/).waitFor();
  await listen(p);
  await p.request.get("/demo/mail-works");
  await p.request.get("/demo/hourly");
  await p.getByText(/went out\./).waitFor({ timeout: 40_000 });
  await p.waitForTimeout(300);
  expect(/^BODY/.test(await focus(p)), "focus isn't taken from someone who didn't ask");
  const heard = await said(p);
  expect(heard.filter((t) => /went out\./.test(t)).length === 1, `the open page hears that it went: ${JSON.stringify(heard)}`);
});
step("off and on after a failure", async () => {
  const p = await open(STUCK);
  await go(p, "/settings");
  const card = p.locator("#run");
  await card.getByRole("button", { name: "Try now" }).click();
  await card.getByText(/still didn't go out/).waitFor();
  const select = card.getByLabel("Send me the results once a month");
  await select.selectOption("off");
  await p.waitForTimeout(600);
  await select.selectOption("email");
  await p.waitForTimeout(600);
  if (await card.getByLabel("Email it to").isVisible() && !(await card.getByRole("button", { name: "Send a test" }).isVisible())) {
    await card.getByLabel("Email it to").fill("jane@example.com");
    await card.getByRole("button", { name: "Save" }).click();
  }
  await card.getByText(/^✓ Saved/).waitFor();
  expect((await card.getByText(/went out/).count()) === 0, "a month that never went isn't called sent");
});
for (const [name, run] of steps) {
  try { await run(); console.log("ok", name); } catch (e) { problems.push(`${name}: ${(e as Error).message}`); }
}
await browser.close();
await Bun.write(`${out}/problems.txt`, problems.join("\n"));
console.log(problems.join("\n") || "no problems");
