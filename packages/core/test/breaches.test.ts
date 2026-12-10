import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { recentEvents } from "../src/audit";
import { BREACHES_LISTED, breachCheckDue, breachStatus, checkBreaches, listBreaches } from "../src/breaches";
import { type Context, initialize, openContext } from "../src/context";
import { readCredential } from "../src/credentials";
import { addIdentifier, addPerson, getPerson, removeIdentifier } from "../src/people";
import { readSecret } from "../src/secrets";
import { listUserSettings, setUserSetting } from "../src/settings-keys";
import { listTasks } from "../src/tasks";
import { tempPaths } from "./helpers";

let paths: ReturnType<typeof tempPaths>;
let ctx: Context;
const day = (n: number) => new Date(Date.UTC(2026, 11, 6 + n, 12));
const KEY = "0123456789abcdef0123456789abcdef";

beforeEach(async () => {
  paths = tempPaths();
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "scheduler");
});
afterEach(() => paths.cleanup());

const person = (name: string, emails: string[], consent = true) =>
  addPerson(ctx, {
    displayName: name,
    jurisdiction: "AZ",
    consent,
    identifiers: [
      { kind: "name", value: `${name} Doe` },
      ...emails.map((value) => ({ kind: "email" as const, value })),
    ],
  });

const adobe = {
  Name: "Adobe",
  Title: "Adobe",
  Domain: "adobe.com",
  BreachDate: "2013-10-04",
  DataClasses: ["Email addresses", "Passwords"],
};
const linkedin = { Name: "LinkedIn", Title: "LinkedIn", BreachDate: "2012-05-05", DataClasses: ["Email addresses"] };

/** A fake HIBP: answers per address, and records what was asked. */
function hibp(answers: Record<string, unknown[] | number>) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetch = (async (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ url, headers: init.headers });
    const address = decodeURIComponent(url.split("/breachedaccount/")[1]!.split("?")[0]!);
    const a = answers[address];
    if (typeof a === "number") return new Response("", { status: a, headers: { "retry-after": "1" } });
    return a?.length ? Response.json(a) : new Response("", { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}
const noSleep = async () => {};

describe("breach watch", () => {
  test("off without a key", async () => {
    person("Jane", ["jane@example.com"]);
    expect(breachCheckDue(ctx, day(0), "")).toBe(false);
    expect(breachStatus(ctx, "").configured).toBe(false);
    await expect(checkBreaches(ctx, day(0), { key: "" })).rejects.toThrow("Settings > Breach watch");
    expect(readCredential(undefined, "hibp_key", { HIBP_API_KEY: ` ${KEY}\n` })).toBe(KEY);
    expect(readCredential(undefined, "hibp_key", { PD_HIBP_KEY_FILE: "/nonexistent" })).toBe("");
    // An empty variable counts as unset, so the file is read.
    const file = `${paths.dataDir}/key`;
    writeFileSync(file, `${KEY}\n`);
    expect(readSecret("x", { env: "X_KEY", fileVar: "X_FILE" }, { X_KEY: "", X_FILE: file })).toBe(KEY);
  });

  test("checks active people's emails, tells each person once, and never stores the address", async () => {
    const jane = person("Jane", ["jane@example.com", "jq@example.com"]);
    const sam = person("Sam", ["sam@example.com"]);
    person("Inactive", ["off@example.com"], false);
    const { fetch, calls } = hibp({ "jane@example.com": [adobe, linkedin], "jq@example.com": [adobe] });
    const sleeps: number[] = [];
    const r = await checkBreaches(ctx, day(0), { key: KEY, fetch, sleep: async (ms) => void sleeps.push(ms) });
    expect(r.checked).toBe(3);
    expect(calls.map((c) => c.headers["hibp-api-key"])).toEqual([KEY, KEY, KEY]);
    expect(calls[0]!.headers["user-agent"]).toBe("broker-break");
    expect(calls.some((c) => c.url.includes("off%40example.com"))).toBe(false);
    expect(sleeps).toEqual([6500, 6500]); // under HIBP's 10 a minute

    const notices = listTasks(ctx).filter((t) => t.kind === "notice");
    expect(notices).toHaveLength(1);
    expect(notices[0]!.personId).toBe(jane.id);
    expect(notices[0]!.notes).toContain("2 data breaches: Adobe (2013): email addresses, passwords; LinkedIn (2012)");
    expect(notices[0]!.notes).not.toContain("example.com");
    expect(listBreaches(ctx, jane.id).map((b) => b.name)).toEqual(["Adobe", "Adobe", "LinkedIn"]);
    expect(listBreaches(ctx, sam.id)).toEqual([]);
    expect(JSON.stringify(recentEvents(ctx.db))).not.toContain("example.com");

    // Nothing new: no new notice. A new breach: a notice for it alone.
    await checkBreaches(ctx, day(1), { key: KEY, fetch, sleep: noSleep, force: true });
    expect(listTasks(ctx).filter((t) => t.kind === "notice")).toHaveLength(1);
    const later = hibp({ "sam@example.com": [linkedin] });
    const r2 = await checkBreaches(ctx, day(2), { key: KEY, fetch: later.fetch, sleep: noSleep, force: true });
    expect("people" in r2 && r2.people).toEqual([
      { personId: sam.id, newBreaches: ["LinkedIn"], task: expect.any(String) },
    ]);
  });

  test("runs on the household interval", async () => {
    person("Jane", ["jane@example.com"]);
    const { fetch } = hibp({});
    expect(breachCheckDue(ctx, day(0), KEY)).toBe(true);
    await checkBreaches(ctx, day(0), { key: KEY, fetch, sleep: noSleep });
    expect(breachCheckDue(ctx, day(6), KEY)).toBe(false);
    expect((await checkBreaches(ctx, day(6), { key: KEY, fetch, sleep: noSleep })).skipped).toBe("not_due");
    expect(breachCheckDue(ctx, day(7), KEY)).toBe(true);
    setUserSetting(ctx, "frequency.breach_check_days", "30");
    expect(breachCheckDue(ctx, day(7), KEY)).toBe(false);
    expect(listUserSettings(ctx).find((s) => s.key === "frequency.breach_check_days")?.tokenUsage).toBe("none");
  });

  test("waits out a rate limit, and records errors without the address", async () => {
    person("Jane", ["jane@example.com"]);
    let n = 0;
    const flaky = (async () =>
      ++n === 1
        ? new Response("", { status: 429, headers: { "retry-after": "3" } })
        : Response.json([adobe])) as unknown as typeof fetch;
    const waits: number[] = [];
    await checkBreaches(ctx, day(0), { key: KEY, fetch: flaky, sleep: async (ms) => void waits.push(ms) });
    expect(waits).toEqual([3500]);
    expect(listBreaches(ctx)).toHaveLength(1);

    const bad = hibp({ "jane@example.com": 401 });
    const err = await checkBreaches(ctx, day(30), { key: KEY, fetch: bad.fetch, sleep: noSleep }).catch((e) => e);
    expect(err.code).toBe("hibp_key_invalid");
    expect(breachStatus(ctx, KEY).lastError).toContain("didn't accept");
    expect(String(err.message)).not.toContain("jane");
    expect(breachCheckDue(ctx, day(30), KEY)).toBe(false); // a failed check waits a day
    expect(breachCheckDue(ctx, new Date(day(31).getTime() + 60_000), KEY)).toBe(true);
  });

  test("gives up after three rate limits, or a long retry-after", async () => {
    person("Jane", ["jane@example.com"]);
    const limited = hibp({ "jane@example.com": 429 });
    await expect(checkBreaches(ctx, day(0), { key: KEY, fetch: limited.fetch, sleep: noSleep })).rejects.toThrow("429");
    expect(limited.calls).toHaveLength(3);
    const long = (async () =>
      new Response("", { status: 429, headers: { "retry-after": "3600" } })) as unknown as typeof fetch;
    await expect(checkBreaches(ctx, day(0), { key: KEY, fetch: long, sleep: noSleep, force: true })).rejects.toThrow(
      "429",
    );
  });

  test("a failure partway keeps what earlier people's checks found", async () => {
    const jane = person("Jane", ["jane@example.com"]);
    person("Sam", ["sam@example.com"]);
    const { fetch } = hibp({ "jane@example.com": [adobe], "sam@example.com": 500 });
    await expect(checkBreaches(ctx, day(0), { key: KEY, fetch, sleep: noSleep })).rejects.toThrow("500");
    expect(listBreaches(ctx).map((b) => b.personId)).toEqual([jane.id]);
    expect(listTasks(ctx).filter((t) => t.kind === "notice")).toHaveLength(1);
    expect(breachStatus(ctx, KEY)).toMatchObject({ lastRun: null, lastError: "Have I Been Pwned answered 500." });
  });

  test("drops malformed entries, skips addresses HIBP refuses, and caps the notice", async () => {
    const jane = person("Jane", ["jane@example.com", "weird@example.com"]);
    const many = Array.from({ length: BREACHES_LISTED + 2 }, (_, i) => ({
      Name: `Site${i}`,
      BreachDate: "2020-01-01",
    }));
    const { fetch } = hibp({
      "jane@example.com": [...many, { Name: "" }, { Title: "no name" }, "junk", { Name: "Bad", BreachDate: 5 }],
      "weird@example.com": 400,
    });
    const r = await checkBreaches(ctx, day(0), { key: KEY, fetch, sleep: noSleep });
    expect(r).toMatchObject({ checked: 1, refused: 1 });
    expect(listBreaches(ctx, jane.id)).toHaveLength(BREACHES_LISTED + 2);
    expect(listTasks(ctx)[0]!.notes).toContain("; and 2 more (all of them are under Settings > Breach watch)");
    const notList = (async () => Response.json({ oops: true })) as unknown as typeof fetch;
    await expect(checkBreaches(ctx, day(0), { key: KEY, fetch: notList, sleep: noSleep, force: true })).rejects.toThrow(
      "isn't a list",
    );
  });

  test("an address removed and added again isn't announced again", async () => {
    const jane = person("Jane", ["jane@example.com"]);
    const { fetch } = hibp({ "jane@example.com": [adobe], "new@example.com": [adobe] });
    await checkBreaches(ctx, day(0), { key: KEY, fetch, sleep: noSleep });
    const id = getPerson(ctx, jane.id, { reveal: false }).identifiers.find((i) => i.kind === "email")!.id;
    removeIdentifier(ctx, jane.id, id);
    addIdentifier(ctx, jane.id, { kind: "email", value: "jane@example.com" });
    addIdentifier(ctx, jane.id, { kind: "email", value: "new@example.com" });
    await checkBreaches(ctx, day(1), { key: KEY, fetch, sleep: noSleep, force: true });
    expect(listTasks(ctx).filter((t) => t.kind === "notice")).toHaveLength(1);
    expect(listBreaches(ctx, jane.id)).toHaveLength(3); // the removed address's row stays, without its address
  });
});
