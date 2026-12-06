import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Context, initialize, openContext } from "../src/context";
import { message } from "../src/db/schema";
import { addTask } from "../src/job-common";
import { listMessages, resendTaskMessage } from "../src/messaging";
import { type SmsApi, type SmsMessage, setSmsSetup, syncSms, twilioApi } from "../src/sms";
import { listTasks } from "../src/tasks";
import { tempPaths } from "./helpers";

let paths: ReturnType<typeof tempPaths>;
let ctx: Context;
const ME = "+16025550111";
const FROM = "+16025550100";
const t0 = new Date("2026-12-06T12:00:00Z");
const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);

beforeEach(async () => {
  paths = tempPaths();
  await initialize(paths, { actor: "test" });
  ctx = { ...(await openContext(paths, "test")), actor: "sms" };
  setSmsSetup(ctx, { from: FROM, to: [ME] });
});
afterEach(() => paths.cleanup());

const task = (kind: "setup" | "notice", notes: string) =>
  ctx.db.transaction((tx) => addTask(tx, t0.toISOString(), { kind, notes }));

function fakeTwilio() {
  const sent: { sid: string; to: string; body: string }[] = [];
  const inbox: SmsMessage[] = [];
  const redacted: string[] = [];
  let n = 0;
  const api: SmsApi = {
    send: async (_from, to, body) => {
      const sid = `SM${++n}`;
      sent.push({ sid, to, body });
      return { sid };
    },
    received: async () => [...inbox].reverse(),
    redact: async (sid) => {
      redacted.push(sid);
    },
  };
  const say = (body: string, from = ME, when = at(1)) =>
    inbox.push({
      sid: `IN${inbox.length + 1}`,
      from,
      to: FROM,
      body,
      direction: "inbound",
      date_sent: when.toUTCString(),
    });
  return { api, sent, redacted, say };
}

describe("text messages", () => {
  test("texts each task once with a number; a numbered or lone reply answers it", async () => {
    const a = task("setup", "Turn on Results about you.");
    const fake = fakeTwilio();
    expect(await syncSms(ctx, fake.api, at(0))).toMatchObject({ sent: 1 });
    expect(fake.sent[0]!.body).toContain("Broker Break #1");
    expect(fake.sent[0]!.body).toContain('like "1 done"');
    expect(await syncSms(ctx, fake.api, at(0))).toMatchObject({ sent: 0 });

    // Only one is waiting, so "done" alone answers it.
    fake.say("Done");
    expect(await syncSms(ctx, fake.api, at(2))).toMatchObject({ answered: 1 });
    expect(listTasks(ctx).some((t) => t.id === a)).toBe(false);

    const b = task("setup", "Two");
    task("notice", "Three");
    await syncSms(ctx, fake.api, at(3));
    fake.say("skip", ME, at(4)); // two waiting: which?
    await syncSms(ctx, fake.api, at(4));
    expect(fake.sent.at(-1)!.body).toContain("Which one?");
    const code = fake.sent.find((s) => s.body.includes("Two"))!.body.match(/#(\d+)/)![1];
    fake.say(`#${code} skip`, ME, at(5));
    fake.say("STOP", ME, at(5)); // Twilio's to answer
    expect(await syncSms(ctx, fake.api, at(5))).toMatchObject({ answered: 1 });
    expect(listTasks(ctx).some((t) => t.id === b)).toBe(false);
    expect(fake.sent.at(-1)!.body).not.toContain("didn't catch");
  });

  test("ignores strangers, old texts and repeats; tells the person what didn't work", async () => {
    task("setup", "One");
    const fake = fakeTwilio();
    fake.say("1 done", ME, at(-60)); // before setup
    await syncSms(ctx, fake.api, at(0));
    fake.say("1 done", "+19995550000", at(1));
    expect(await syncSms(ctx, fake.api, at(1))).toMatchObject({ answered: 0, ignored: 1 });
    fake.say("1 maybe", ME, at(2));
    await syncSms(ctx, fake.api, at(2));
    expect(fake.sent.at(-1)!.body).toContain("#1: I didn't catch that");
    fake.say("7 done", ME, at(3));
    await syncSms(ctx, fake.api, at(3));
    expect(fake.sent.at(-1)!.body).toContain("#7 isn't waiting");
    fake.say("1 done", ME, at(4));
    expect(await syncSms(ctx, fake.api, at(4))).toMatchObject({ answered: 1 });
    expect(await syncSms(ctx, fake.api, at(5))).toMatchObject({ answered: 0 }); // not handled twice
  });

  test("removes words from Twilio's log once delivered or handled, and keeps them sealed here", async () => {
    task("setup", "One");
    const fake = fakeTwilio();
    await syncSms(ctx, fake.api, at(0));
    expect(fake.redacted).toEqual([]); // not delivered yet
    fake.say("1 done", ME, at(1));
    await syncSms(ctx, fake.api, at(1));
    expect(fake.redacted).toContain("IN1");
    await syncSms(ctx, fake.api, at(20));
    expect(fake.redacted).toContain("SM1");
    const rows = ctx.db.select().from(message).all();
    expect(rows.every((m) => !m.bodySealed?.includes("One"))).toBe(true);
    expect(listMessages(ctx)[0]).toMatchObject({ channel: "sms", reply: "1 done" });
  });

  test("resending texts the task again; setup needs real numbers", async () => {
    task("setup", "One");
    const fake = fakeTwilio();
    await syncSms(ctx, fake.api, at(0));
    resendTaskMessage(ctx, listTasks(ctx)[0]!.id);
    expect(await syncSms(ctx, fake.api, at(1))).toMatchObject({ sent: 1 });
    expect(fake.sent.at(-1)!.body).toContain("#1"); // same number
    expect(() => setSmsSetup(ctx, { from: "602-555-0100", to: [ME] })).toThrow("+16025550100");
    expect(() => setSmsSetup(ctx, { from: FROM, to: [] })).toThrow("at least one");
  });

  test("talks to Twilio's API with basic auth and form bodies", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchFake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ sid: "SM9", messages: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    const api = twilioApi({ sid: `AC${"0".repeat(32)}`, token: "secret" }, fetchFake);
    await api.send(FROM, ME, "hi");
    await api.received(FROM, t0);
    await api.redact("SM9");
    expect(calls[0]!.url).toEndWith("/Messages.json");
    expect(String(calls[0]!.init.body)).toBe("From=%2B16025550100&To=%2B16025550111&Body=hi");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toStartWith("Basic ");
    expect(calls[1]!.url).toContain("DateSent%3E=2026-12-06");
    expect(String(calls[2]!.init.body)).toBe("Body=");
  });
});
