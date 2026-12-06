import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Context, initialize, openContext } from "../src/context";
import { addTask } from "../src/job-common";
import { listMessages, resendTaskMessage } from "../src/messaging";
import { type SmsApi, type SmsMessage, setSmsSetup, syncSms, twilioApi } from "../src/sms";
import { listTasks } from "../src/tasks";
import { tempPaths } from "./helpers";

let paths: ReturnType<typeof tempPaths>;
let ctx: Context;
const ME = "+16025550111";
const PARTNER = "+16025550122";
const FROM = "+16025550100";
const t0 = new Date("2026-12-06T12:00:00Z");
const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
const sid = (n: number, p = "SM") => `${p}${String(n).padStart(32, "0")}`;

beforeEach(async () => {
  paths = tempPaths();
  await initialize(paths, { actor: "test" });
  ctx = { ...(await openContext(paths, "test")), actor: "sms" };
  setSmsSetup(ctx, { from: FROM, to: [ME] });
});
afterEach(() => paths.cleanup());

const task = (kind: "setup" | "notice" | "approve", notes: string) =>
  ctx.db.transaction((tx) => addTask(tx, t0.toISOString(), { kind, notes }));
const open = () => listTasks(ctx).map((t) => t.id);

function fakeTwilio(opts: { failTo?: string } = {}) {
  const sent: { sid: string; to: string; body: string }[] = [];
  const inbox: SmsMessage[] = [];
  const redacted: string[] = [];
  let n = 0;
  const api: SmsApi = {
    send: async (_from, to, body) => {
      if (to === opts.failTo) throw new Error("undeliverable");
      const s = sid(++n);
      sent.push({ sid: s, to, body });
      return { sid: s };
    },
    received: async (_to, from) => inbox.filter((m) => m.from === from).reverse(),
    redact: async (s) => {
      redacted.push(s);
    },
  };
  const say = (body: string, from = ME, when = at(1)) =>
    inbox.push({
      sid: sid(inbox.length + 1, "MM"),
      from,
      to: FROM,
      body,
      direction: "inbound",
      date_sent: when.toUTCString(),
    });
  const codeOf = (notes: string) => sent.find((s) => s.body.includes(notes))!.body.match(/#(\d+)/)![1]!;
  return { api, sent, redacted, say, codeOf, fix: () => delete opts.failTo };
}

describe("text messages", () => {
  test("texts each task once with a number, and the numbered reply answers it", async () => {
    const a = task("setup", "Turn on Results about you.");
    const fake = fakeTwilio();
    expect(await syncSms(ctx, fake.api, at(0))).toMatchObject({ sent: 1 });
    expect(fake.sent[0]!.body).toContain("Broker Break #1");
    expect(fake.sent[0]!.body).toContain('like "1 done"');
    expect(await syncSms(ctx, fake.api, at(0))).toMatchObject({ sent: 0 });

    // A bare answer isn't enough, even with one step waiting.
    fake.say("Done");
    fake.say("thanks"); // needs no (paid) reply
    await syncSms(ctx, fake.api, at(2));
    expect(open()).toContain(a);
    expect(fake.sent.filter((s) => s.body.includes("Start your reply"))).toHaveLength(1);
    fake.say("1done", ME, at(3));
    fake.say("STOP", ME, at(3)); // Twilio's to answer
    expect(await syncSms(ctx, fake.api, at(3))).toMatchObject({ answered: 1 });
    expect(open()).not.toContain(a);
  });

  test("a late reply to a finished step never lands on a newer one, from any number", async () => {
    setSmsSetup(ctx, { from: FROM, to: [ME, PARTNER] });
    task("setup", "One");
    const fake = fakeTwilio();
    await syncSms(ctx, fake.api, at(0));
    fake.say("1 done", ME, at(1));
    await syncSms(ctx, fake.api, at(1));
    const two = task("setup", "Two");
    await syncSms(ctx, fake.api, at(2));
    expect(fake.codeOf("Two")).toBe("2");
    fake.say("1 skip", PARTNER, at(3));
    await syncSms(ctx, fake.api, at(3));
    expect(open()).toContain(two);
    expect(fake.sent.at(-1)).toMatchObject({ to: PARTNER, body: "#1 isn't waiting for an answer." });
  });

  test("an ID is never approved by text", async () => {
    const a = task("approve", "Send the redacted ID to examplebroker?");
    const fake = fakeTwilio();
    await syncSms(ctx, fake.api, at(0));
    expect(fake.sent[0]!.body).toContain("Answer this one on the dashboard or in Discord.");
    fake.say("1 yes");
    await syncSms(ctx, fake.api, at(1));
    expect(open()).toContain(a);
    expect(fake.sent.at(-1)!.body).toContain("needs an answer on the dashboard");
  });

  test("ignores strangers, texts from before setup and repeats; says what didn't work", async () => {
    task("setup", "One");
    const fake = fakeTwilio();
    fake.say("1 done", ME, at(-60)); // before setup
    await syncSms(ctx, fake.api, at(0));
    fake.say("1 done", "+19995550000", at(1));
    expect(await syncSms(ctx, fake.api, at(1))).toMatchObject({ answered: 0 });
    fake.say("1 maybe", ME, at(2));
    await syncSms(ctx, fake.api, at(2));
    expect(fake.sent.at(-1)!.body).toContain("#1: I didn't catch that");
    fake.say("1 done", ME, at(4));
    expect(await syncSms(ctx, fake.api, at(4))).toMatchObject({ answered: 1 });
    expect(await syncSms(ctx, fake.api, at(5))).toMatchObject({ answered: 0 }); // not handled twice
  });

  test("a text that didn't reach every number goes out again with the same number", async () => {
    setSmsSetup(ctx, { from: FROM, to: [ME, PARTNER] });
    task("setup", "One");
    const fake = fakeTwilio({ failTo: PARTNER });
    expect(await syncSms(ctx, fake.api, at(0))).toMatchObject({ sent: 0, failed: 1 });
    fake.fix();
    expect(await syncSms(ctx, fake.api, at(1))).toMatchObject({ sent: 1 });
    expect(fake.sent.map((s) => [s.to, s.body.slice(0, 15)])).toEqual([
      [ME, "Broker Break #1"],
      [ME, "Broker Break #1"],
      [PARTNER, "Broker Break #1"],
    ]);
  });

  test("removes words from Twilio's log once delivered or handled; the reply is kept sealed here", async () => {
    task("setup", "One");
    const fake = fakeTwilio();
    await syncSms(ctx, fake.api, at(0));
    expect(fake.redacted).toEqual([]); // not delivered yet
    fake.say("1 done", ME, at(1));
    await syncSms(ctx, fake.api, at(1));
    expect(fake.redacted).toContain(sid(1, "MM"));
    await syncSms(ctx, fake.api, at(20));
    expect(fake.redacted).toContain(sid(1));
    expect(listMessages(ctx)[0]).toMatchObject({ channel: "sms", reply: "1 done" });
  });

  test("resending texts the task again with its number; setup needs real numbers", async () => {
    task("setup", "One");
    const fake = fakeTwilio();
    await syncSms(ctx, fake.api, at(0));
    resendTaskMessage(ctx, listTasks(ctx)[0]!.id);
    expect(await syncSms(ctx, fake.api, at(1))).toMatchObject({ sent: 1 });
    expect(fake.sent.at(-1)!.body).toContain("#1");
    expect(() => setSmsSetup(ctx, { from: "602-555-0100", to: [ME] })).toThrow("+16025550100");
    expect(() => setSmsSetup(ctx, { from: FROM, to: [] })).toThrow("at least one");
  });

  test("talks to Twilio's API with basic auth, form bodies and pages", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchFake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const page = calls.filter((c) => c.init.method === "GET").length;
      return new Response(
        JSON.stringify({
          sid: sid(9),
          messages: [{ sid: sid(page, "MM") }],
          next_page_uri: page === 1 ? "/2010-04-01/Accounts/AC1/Messages.json?Page=1" : null,
        }),
      );
    }) as unknown as typeof fetch;
    const api = twilioApi({ sid: `AC${"0".repeat(32)}`, token: "secret" }, fetchFake);
    await api.send(FROM, ME, "hi");
    expect(await api.received(FROM, ME, t0)).toHaveLength(2);
    await api.redact(sid(9));
    await expect(api.redact("../x")).rejects.toThrow("Not a Twilio message id");
    expect(calls[0]!.url).toEndWith("/Messages.json");
    expect(String(calls[0]!.init.body)).toBe("From=%2B16025550100&To=%2B16025550111&Body=hi");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toStartWith("Basic ");
    expect(calls[1]!.url).toContain("From=%2B16025550111");
    expect(calls[1]!.url).toContain("DateSent%3E=2026-12-06");
    expect(calls[2]!.url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json?Page=1");
    expect(String(calls[3]!.init.body)).toBe("Body=");
  });
});
