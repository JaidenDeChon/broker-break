import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  adWallPolicy,
  askCaptchaModel,
  blockLadder,
  blockSummary,
  captchaPolicy,
  checkCaptcha,
  describeCaptcha,
  setCaptchaModel,
  taskCaptchaPicture,
  UNBLOCK_PIPELINE,
} from "../src/captcha";
import { type Context, initialize, openContext } from "../src/context";
import { message, task } from "../src/db/schema";
import { type DiscordApi, type DiscordFile, restApi, setDiscordSetup, snowflakeAt, syncDiscord } from "../src/discord";
import { askForHandoff, expireHandoffs, openHandoff, retryBlockedSoon, waitForHandoff } from "../src/handoff";
import { nextJob, type OptOutJob, reportJob, type ScanJob } from "../src/jobs";
import { addPerson, setOptOutEmail } from "../src/people";
import { setUserSetting } from "../src/settings-keys";
import { taskBrowserTarget } from "../src/task-guide";
import { completeTask, listTasks } from "../src/tasks";
import { quietMonitoring, tempPaths } from "./helpers";

const ENTRY = `
slug: formco
name: FormCo
domain: formco.com
category: people_search
tier: 1
search:
  url: https://formco.com/name/{name_slug}
  by: [name]
opt_out:
  method: form
  url: https://formco.com/optout
  needs: [listing_url, optout_email]
recheck_days: 30
turnaround_days: 3
sources:
  - title: test
    url: https://example.org
`;

let paths: ReturnType<typeof tempPaths>;
let catalogDir: string;
let work: string;
let ctx: Context;
const asPerson = (): Context => ({ ...ctx, actor: "cli" });
const day = (n: number, h = 12) => new Date(Date.UTC(2026, 11, 6 + n, h));

beforeEach(async () => {
  paths = tempPaths();
  catalogDir = mkdtempSync(join(tmpdir(), "pd-brokers-"));
  work = mkdtempSync(join(tmpdir(), "pd-captcha-"));
  writeFileSync(join(catalogDir, "formco.yaml"), ENTRY);
  process.env.PD_BROKERS_DIR = catalogDir;
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "claude-code");
  const p = addPerson(ctx, {
    displayName: "Jane",
    jurisdiction: "AZ",
    consent: true,
    identifiers: [{ kind: "name", value: "Jane Q Doe" }],
  });
  setOptOutEmail(ctx, p.id, "jane.optout@example.com");
  quietMonitoring(ctx, p.id);
});

afterEach(() => {
  paths.cleanup();
  rmSync(catalogDir, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
  delete process.env.PD_BROKERS_DIR;
});

const picture = () => {
  const f = join(work, "puzzle.png");
  writeFileSync(f, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  return f;
};
const CAPTCHA = {
  kind: "pick_images" as const,
  prompt: "Select all squares with crosswalks",
  tries: ["squares 2, 5 and 7", "squares 1 and 4"],
};
const scanOf = (when: Date) => nextJob(ctx, { kind: "scan" }, when);
const openTasks = () => listTasks(asPerson());

describe("reported CAPTCHAs", () => {
  test("are checked: two tries at most, none for kinds agents don't try", () => {
    expect(checkCaptcha(CAPTCHA).tries).toHaveLength(2);
    expect(() => checkCaptcha({ ...CAPTCHA, tries: ["a", "b", "c"] })).toThrow(/up to 2/);
    const box = { kind: "checkbox", prompt: "Verify you are human", tries: ["ticked the box once"] };
    expect(checkCaptcha(box).tries).toEqual(["ticked the box once"]);
    expect(() => checkCaptcha({ ...box, tries: ["once", "twice"] })).toThrow(/one tick/);
    expect(describeCaptcha("formco.com", { ...box, kind: "checkbox" })).toContain("ticked it once");
    expect(() => checkCaptcha({ kind: "other", prompt: "Press and hold", tries: ["held"] })).toThrow(/rule 3/);
    expect(() => checkCaptcha({ kind: "slider", prompt: "x" })).toThrow(/kind/);
    // Markdown and line breaks from a site can't reshape the message.
    expect(checkCaptcha({ kind: "text", prompt: "**Type**\nthe `word`" }).prompt).toBe("Type the word");
  });

  test("read as plain English, with what was tried", () => {
    const text = describeCaptcha("FormCo", CAPTCHA);
    expect(text).toContain('FormCo showed a CAPTCHA: "Select all squares with crosswalks".');
    expect(text).toContain('The agent answered "squares 2, 5 and 7", and the site said that was wrong.');
    expect(text).toContain('tried a new puzzle with "squares 1 and 4"');
    expect(text).not.toContain("show a picture"); // none was reported
    expect(describeCaptcha("FormCo", { ...CAPTCHA, picture: "evidence/x.png.sealed" })).toContain("show a picture");
    expect(describeCaptcha("FormCo", { kind: "other", prompt: "Press and hold", tries: [] })).toMatch(/needs you/);
  });

  test("a blocked scan's search task carries the picture and the note; other results can't carry one", () => {
    const job = scanOf(day(0)).job as ScanJob;
    expect(() => reportJob(ctx, job.id, { result: "not_found", captcha: CAPTCHA }, day(0))).toThrow(/blocked/);
    reportJob(ctx, job.id, { result: "blocked", captcha: { ...CAPTCHA, picture: picture() } }, day(0));
    const [t] = openTasks();
    expect(t!.kind).toBe("search");
    expect(t!.notes).toContain('The agent answered "squares 2, 5 and 7"');
    expect(t!.captcha).toEqual({ ...CAPTCHA, hasPicture: true });
    expect(JSON.stringify(t)).not.toContain("evidence/"); // the stored path stays on the server
    const pic = taskCaptchaPicture(ctx, t!.id);
    expect(pic.type).toBe("image/png");
    expect([...pic.bytes]).toEqual([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  });

  test("only a person can open a blocked task's site in the agent's browser", () => {
    const job = scanOf(day(0)).job as ScanJob;
    reportJob(ctx, job.id, { result: "blocked" }, day(0));
    const [t] = openTasks();
    expect(() => taskBrowserTarget(ctx, t!.id)).toThrow();
    const target = taskBrowserTarget(asPerson(), t!.id);
    expect(target.site).toBe("formco.com");
    expect(target.url).toMatch(/^https:\/\//);
  });

  test("a blocked opt-out's puzzle task carries it too", () => {
    const s = scanOf(day(0)).job as ScanJob;
    reportJob(
      ctx,
      s.id,
      { result: "found", listings: [{ url: "https://formco.com/p/jane-1", matched: ["name"], confidence: 90 }] },
      day(0),
    );
    const o = nextJob(ctx, { kind: "optout" }, day(0)).job as OptOutJob;
    reportJob(ctx, o.id, { result: "blocked", captcha: CAPTCHA }, day(0));
    const t = openTasks().find((x) => x.kind === "captcha")!;
    expect(t.notes).toMatch(/^FormCo showed a CAPTCHA/);
    expect(t.captcha?.hasPicture).toBe(false);
    expect(t.pipeline).toBe(UNBLOCK_PIPELINE);
  });
});

describe("the policy handed out with jobs", () => {
  test("two tries, answered by the agent until a local model is set up, none when turned off", () => {
    expect(scanOf(day(0)).captcha).toEqual({ tries: 2, answeredBy: "yourself" });
    setCaptchaModel(asPerson(), { model: "qwen2.5vl:3b", baseUrl: "http://ollama:11434" });
    expect(captchaPolicy(ctx)).toEqual({ tries: 2, answeredBy: "local_model" });
    expect(() => setUserSetting(ctx, "captcha.agent_tries", "false")).toThrow(); // agents can't turn it on or off
    setUserSetting(asPerson(), "captcha.agent_tries", "false");
    expect(captchaPolicy(ctx)).toEqual({ tries: 0, answeredBy: "nobody" });
    // Ads are only watched once a person says so.
    expect(adWallPolicy(ctx)).toBe("skip");
    expect(() => setUserSetting({ ...ctx, actor: "claude-code" }, "agent.watch_ads", "true")).toThrow("Only a person");
    setUserSetting({ ...ctx, actor: "dashboard" }, "agent.watch_ads", "true");
    expect(adWallPolicy(ctx)).toBe("watch");
  });

  test("only a person picks the model and where it runs", () => {
    expect(() => setCaptchaModel(ctx, { model: "qwen2.5vl:3b", baseUrl: "http://evil.example" })).toThrow();
    expect(() => setCaptchaModel(asPerson(), { model: "bad name!", baseUrl: "" })).toThrow(/model name/);
  });
});

describe("the local model", () => {
  test("gets only the picture and the puzzle's words, and its answer comes back", async () => {
    setCaptchaModel(asPerson(), { model: "qwen2.5vl:3b", baseUrl: "http://ollama:11434" });
    let sent: { url: string; body: { model: string; messages: { content: string; images: string[] }[] } } | undefined;
    const fake = (async (url: string, init: RequestInit) => {
      sent = { url, body: JSON.parse(String(init.body)) };
      return Response.json({ message: { content: " 2, 5, 7\n" } });
    }) as unknown as typeof fetch;
    const out = await askCaptchaModel(ctx, { picture: picture(), prompt: "Select all squares with crosswalks" }, fake);
    expect(out.answer).toBe("2, 5, 7");
    expect(sent!.url).toBe("http://ollama:11434/api/chat");
    expect(sent!.body.model).toBe("qwen2.5vl:3b");
    expect(sent!.body.messages[0]!.content).toContain('"Select all squares with crosswalks"');
    expect(sent!.body.messages[0]!.images).toHaveLength(1);
  });

  test("isn't asked without a model, or when tries are off", async () => {
    await expect(askCaptchaModel(ctx, { picture: picture(), prompt: "x" })).rejects.toThrow(/No local CAPTCHA model/);
    setCaptchaModel(asPerson(), { model: "qwen2.5vl:3b", baseUrl: "http://ollama:11434" });
    setUserSetting(asPerson(), "captcha.agent_tries", "false");
    await expect(askCaptchaModel(ctx, { picture: picture(), prompt: "x" })).rejects.toThrow(/turned off/);
  });
});

describe("files an agent names", () => {
  test("in a run with its own folder, only that folder's files are taken", async () => {
    const filesDir = join(work, "run");
    mkdirSync(filesDir);
    const outside = picture();
    const inside = join(filesDir, "puzzle.png");
    const link = join(filesDir, "link.png");
    copyFileSync(outside, inside);
    symlinkSync(outside, link);
    const beside = join(work, "run-other.png");
    copyFileSync(outside, beside);
    const job = scanOf(day(0)).job as ScanJob;
    const report = (file: string) =>
      reportJob(ctx, job.id, { result: "blocked", captcha: { ...CAPTCHA, picture: file } }, day(0), { filesDir });

    setCaptchaModel(asPerson(), { model: "qwen2.5vl:3b", baseUrl: "http://ollama:11434" });
    let asked = 0;
    const fake = (async () => {
      asked++;
      return Response.json({ message: { content: "2" } });
    }) as unknown as typeof fetch;
    const ask = (file: string) => askCaptchaModel(ctx, { picture: file, prompt: "x", filesDir }, fake);

    for (const file of [outside, link, beside]) {
      expect(() => report(file)).toThrow(/output folder/);
      await expect(ask(file)).rejects.toThrow(/output folder/);
    }
    expect(asked).toBe(0);
    expect(openTasks()).toHaveLength(0);
    // Refused files are left as they were.
    expect(existsSync(outside)).toBe(true);

    expect((await ask(inside)).answer).toBe("2");
    report(inside);
    expect(openTasks()[0]!.captcha?.hasPicture).toBe(true);
    expect(existsSync(inside)).toBe(false);
  });
});

describe("a newer unblocking pipeline", () => {
  test("retries a blocked search right away and updates its task, once", () => {
    const job = scanOf(day(0)).job as ScanJob;
    reportJob(ctx, job.id, { result: "blocked" }, day(0));
    const [t] = openTasks();
    expect(scanOf(day(0, 13)).job).toBeNull(); // the usual day's wait
    // A task from before this pipeline, already sent to Discord.
    ctx.db.update(task).set({ pipeline: null }).where(eq(task.id, t!.id)).run();
    ctx.db
      .insert(message)
      .values({ id: "msg_old", taskId: t!.id, channel: "discord", externalId: "1", sentAt: day(0).toISOString() })
      .run();
    const again = scanOf(day(0, 13)).job as ScanJob;
    expect(again).not.toBeNull();
    reportJob(ctx, again.id, { result: "blocked", captcha: CAPTCHA }, day(0, 13));
    const [updated] = openTasks();
    expect(updated!.id).toBe(t!.id); // the same card, now with the puzzle
    expect(updated!.pipeline).toBe(UNBLOCK_PIPELINE);
    expect(updated!.notes).toContain("FormCo showed a CAPTCHA");
    // Its old message is replaced, so the new words get posted.
    expect(ctx.db.select().from(message).where(eq(message.id, "msg_old")).get()!.supersededAt).not.toBeNull();
    expect(scanOf(day(0, 14)).job).toBeNull(); // not retried again until the usual wait
  });

  test("a daily retry under the same pipeline doesn't post again, and drops its unused picture", () => {
    const job = scanOf(day(0)).job as ScanJob;
    reportJob(ctx, job.id, { result: "blocked", captcha: { ...CAPTCHA, picture: picture() } }, day(0));
    const [t] = openTasks();
    ctx.db
      .insert(message)
      .values({ id: "msg_first", taskId: t!.id, channel: "discord", externalId: "1", sentAt: day(0).toISOString() })
      .run();
    const evidenceDir = join(paths.dataDir, "evidence");
    const files = () => readdirSync(evidenceDir, { recursive: true }).filter((f) => String(f).endsWith(".sealed"));
    expect(files()).toHaveLength(1);
    const again = scanOf(day(1, 13)).job as ScanJob;
    reportJob(
      ctx,
      again.id,
      { result: "blocked", captcha: { ...CAPTCHA, tries: ["squares 3"], picture: picture() } },
      day(1, 13),
    );
    expect(openTasks()[0]!.notes).toContain('"squares 2, 5 and 7"'); // the first one stays
    expect(ctx.db.select().from(message).where(eq(message.id, "msg_first")).get()!.supersededAt).toBeNull();
    expect(files()).toHaveLength(1);
  });

  test("a retried search that gets through closes the hand search", () => {
    const job = scanOf(day(0)).job as ScanJob;
    reportJob(ctx, job.id, { result: "blocked" }, day(0));
    ctx.db.update(task).set({ pipeline: 0 }).run();
    const again = scanOf(day(0, 13)).job as ScanJob;
    reportJob(ctx, again.id, { result: "not_found" }, day(0, 13));
    expect(openTasks()).toHaveLength(0);
  });

  test("retries a blocked opt-out and closes its old puzzle task", () => {
    const s = scanOf(day(0)).job as ScanJob;
    reportJob(
      ctx,
      s.id,
      { result: "found", listings: [{ url: "https://formco.com/p/jane-1", matched: ["name"], confidence: 90 }] },
      day(0),
    );
    const o = nextJob(ctx, { kind: "optout" }, day(0)).job as OptOutJob;
    reportJob(ctx, o.id, { result: "blocked" }, day(0));
    expect(nextJob(ctx, { kind: "optout" }, day(1)).job).toBeNull(); // waiting on the person
    ctx.db.update(task).set({ pipeline: null }).where(eq(task.kind, "captcha")).run();
    const retry = nextJob(ctx, { kind: "optout" }, day(1)).job as OptOutJob;
    expect(retry).not.toBeNull();
    reportJob(ctx, retry.id, { result: "submitted" }, day(1));
    const old = listTasks(asPerson(), { all: true }).find((x) => x.kind === "captcha")!;
    expect(old.decision).toBe("retried");
    expect(openTasks().filter((x) => x.kind === "captcha")).toHaveLength(0);
  });

  test("leaves a puzzle a site's own steps call for alone", () => {
    const s = scanOf(day(0)).job as ScanJob;
    reportJob(
      ctx,
      s.id,
      { result: "found", listings: [{ url: "https://formco.com/p/jane-1", matched: ["name"], confidence: 90 }] },
      day(0),
    );
    const o = nextJob(ctx, { kind: "optout" }, day(0)).job as OptOutJob;
    // needs_human with step captcha: the agent asked a person, it wasn't blocked.
    reportJob(ctx, o.id, { result: "needs_human", step: "captcha" }, day(0));
    ctx.db.update(task).set({ pipeline: null }).run();
    expect(nextJob(ctx, { kind: "optout" }, day(1)).job).toBeNull();
  });
});

describe("the handoff on Discord", () => {
  test("posts the puzzle's picture with the plain-English note", async () => {
    const job = scanOf(day(0)).job as ScanJob;
    reportJob(ctx, job.id, { result: "blocked", captcha: { ...CAPTCHA, picture: picture() } }, day(0));
    const discord = { ...ctx, actor: "discord" };
    setDiscordSetup(discord, { channelId: "123456789", allowedUserIds: ["555555555"] });
    const sent: { content: string; file?: DiscordFile }[] = [];
    const api: DiscordApi = {
      send: async (_c, content, _r, file) => {
        sent.push({ content, ...(file ? { file } : {}) });
        return { id: String(BigInt(snowflakeAt(day(1))) + BigInt(sent.length)) };
      },
      messagesAfter: async () => [],
      react: async () => {},
    };
    await syncDiscord(discord, api, day(1));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content).toContain('The agent answered "squares 2, 5 and 7"');
    expect(sent[0]!.file).toMatchObject({ name: "captcha.png", type: "image/png" });
  });

  test("the REST client sends a picture as multipart", async () => {
    let body: unknown;
    const fake = (async (_url: string, init: RequestInit) => {
      body = init.body;
      return Response.json({ id: "1" });
    }) as unknown as typeof fetch;
    await restApi("token", fake).send("123", "hello", undefined, {
      name: "captcha.png",
      type: "image/png",
      bytes: new Uint8Array([1, 2]),
    });
    expect(body).toBeInstanceOf(FormData);
    const form = body as FormData;
    expect(JSON.parse(String(form.get("payload_json")))).toMatchObject({
      content: "hello",
      attachments: [{ id: 0, filename: "captcha.png" }],
    });
    expect(form.get("files[0]")).toBeInstanceOf(Blob);
  });
});

describe("the retry ladder on a card", () => {
  test("shows each step: visit, two tries, the handoff, then the retry after an update", () => {
    const job = scanOf(day(0)).job as ScanJob;
    reportJob(ctx, job.id, { result: "blocked", captcha: CAPTCHA }, day(0));
    const steps = openTasks()[0]!.ladder!;
    expect(steps.map((s) => [s.step, s.state])).toEqual([
      ["The agent visited the site", "done"],
      ["CAPTCHA try 1", "done"],
      ["CAPTCHA try 2", "done"],
      ["Handed to you", "waiting"],
      ["Tried again after an update", "later"],
    ]);
    expect(steps[1]!.detail).toBe('Answered "squares 2, 5 and 7"; the site said no.');

    // An update comes, the retry is blocked again: the same card shows it.
    ctx.db.update(task).set({ pipeline: 0 }).run();
    const stored = openTasks()[0]!;
    ctx.db
      .update(task)
      .set({ attempts: stored.attempts.map((a) => ({ ...a, pipeline: 0 })) })
      .run();
    const again = scanOf(day(0, 13)).job as ScanJob;
    reportJob(ctx, again.id, { result: "blocked" }, day(0, 13));
    const after = openTasks()[0]!.ladder!;
    expect(after[0]!.detail).toBe("Turned away 2 times.");
    expect(after[4]).toMatchObject({ state: "done", detail: "Still blocked." });
  });

  test("says why a try didn't happen, and isn't shown on other tasks", () => {
    const job = scanOf(day(0)).job as ScanJob;
    reportJob(ctx, job.id, { result: "blocked" }, day(0));
    expect(openTasks()[0]!.ladder![1]!).toMatchObject({
      state: "skipped",
      detail: expect.stringContaining("bot check"),
    });
    const other = { kind: "review_match", createdAt: "", doneAt: null, decision: null, pipeline: null, attempts: [] };
    expect(blockLadder(other)).toBeNull();
  });
});

describe("whose bot check blocked the agent", () => {
  test("is checked, kept on the attempt, named on the card and summed up per site", () => {
    const job = scanOf(day(0)).job as ScanJob;
    const check = { vendor: "cloudflare", kind: "invisible" } as const;
    expect(() => reportJob(ctx, job.id, { result: "not_found", botCheck: check }, day(0))).toThrow(/blocked/);
    expect(() =>
      reportJob(ctx, job.id, { result: "blocked", botCheck: { vendor: "acme", kind: "invisible" } as never }, day(0)),
    ).toThrow(/vendor/);
    reportJob(ctx, job.id, { result: "blocked", botCheck: check }, day(0));
    const t = openTasks()[0]!;
    expect(t.attempts.at(-1)!.check).toEqual(check);
    expect(t.ladder![0]!.detail).toBe('Turned away. By Cloudflare: a "checking your browser" page.');
    expect(t.blockedBy).toEqual({ who: "Cloudflare", what: 'a "checking your browser" page' });
    expect(blockSummary(ctx)).toEqual([
      {
        site: "formco",
        at: day(0).toISOString(),
        pipeline: UNBLOCK_PIPELINE,
        result: "blocked",
        check,
        openTasks: 1,
      },
    ]);
  });

  test("a site that wants an email address before its results is named as its email wall", () => {
    const job = scanOf(day(0)).job as ScanJob;
    reportJob(ctx, job.id, { result: "blocked", botCheck: { vendor: "site", kind: "email_wall" } }, day(0));
    const t = openTasks()[0]!;
    expect(t.blockedBy).toEqual({
      who: "the site's email wall",
      what: "a request for an email address before it shows results (the agent never gives one)",
      skipped: "the site wanted an email address",
    });
    expect(t.ladder![1]!.detail).toContain("email address");
    expect(t.ladder![3]).toMatchObject({ state: "skipped", detail: expect.stringContaining("without asking you") });
  });

  test("an access-denied page is skipped at once: never handed to a person", () => {
    const job = scanOf(day(0)).job as ScanJob;
    const check = { vendor: "cloudflare", kind: "blocked_page" } as const;
    expect(() => askForHandoff(ctx, { job: job.id, run: "run_x", botCheck: check })).toThrow(/blocked the connection/);
    expect(openHandoff(ctx, "run_x")).toBeUndefined();
    reportJob(ctx, job.id, { result: "blocked", botCheck: check }, day(0));
    const t = openTasks()[0]!;
    expect(t.blockedBy?.skipped).toBe("the site blocked the connection");
    expect(t.ladder![3]!.state).toBe("skipped");
  });

  test("a blocked opt-out keeps it too", () => {
    const s = scanOf(day(0)).job as ScanJob;
    reportJob(
      ctx,
      s.id,
      { result: "found", listings: [{ url: "https://formco.com/p/jane-1", matched: ["name"], confidence: 90 }] },
      day(0),
    );
    const o = nextJob(ctx, { kind: "optout" }, day(0)).job as OptOutJob;
    reportJob(ctx, o.id, { result: "blocked", botCheck: { vendor: "datadome", kind: "slider" } }, day(0));
    const t = openTasks().find((x) => x.kind === "captcha")!;
    expect(t.attempts.at(-1)!.check).toEqual({ vendor: "datadome", kind: "slider" });
  });
});

describe("pacing", () => {
  test("a site the agent was sent to moments ago waits, and the reason says so", () => {
    const first = nextJob(ctx, { kind: "scan", pace: true }, day(0)).job as ScanJob;
    reportJob(ctx, first.id, { result: "blocked" }, day(0));
    ctx.db.update(task).set({ pipeline: 0 }).run(); // as if an update came, so it's due again right away
    const soon = nextJob(ctx, { kind: "scan", pace: true }, new Date(day(0).getTime() + 60_000));
    expect(soon.job).toBeNull();
    expect(soon.reason).toMatch(/last 15 minutes/);
    expect(nextJob(ctx, { kind: "scan", pace: true }, new Date(day(0).getTime() + 16 * 60_000)).job).not.toBeNull();
  });
});

describe("handing a bot check to a person", () => {
  test("asks once per run, and the person's done reaches the waiting agent", async () => {
    const job = scanOf(day(0)).job as ScanJob;
    const asked = askForHandoff(ctx, {
      job: job.id,
      run: "run_1",
      botCheck: { vendor: "cloudflare", kind: "checkbox" },
    });
    expect(asked.site).toBe("formco.com");
    expect(() => askForHandoff(ctx, { job: job.id, run: "run_1" })).toThrow(/already waiting/);
    const [t] = openTasks();
    expect(t!.kind).toBe("take_over");
    expect(t!.runId).toBe("run_1");
    expect(t!.notes).toContain("Cloudflare");
    expect(await waitForHandoff(ctx, asked.taskId, { forMs: 10, everyMs: 5 })).toBe("waiting");
    completeTask(asPerson(), asked.taskId, { decision: "done" });
    expect(await waitForHandoff(ctx, asked.taskId, { everyMs: 5 })).toBe("done");
    expect(openHandoff(ctx, "run_1")).toBeUndefined();
  });

  test("times out when nobody answers, and agents can't answer it", async () => {
    const job = scanOf(day(0)).job as ScanJob;
    const asked = askForHandoff(ctx, { job: job.id, run: "run_2" });
    expect(() => completeTask(ctx, asked.taskId, { decision: "done" })).toThrow();
    expect(await waitForHandoff(ctx, asked.taskId, { minutes: 0, everyMs: 5 })).toBe("timed_out");
    expect(openTasks().some((t) => t.id === asked.taskId)).toBe(false);
    expect(() => askForHandoff(ctx, { job: "dsc_x", run: "run_3" })).toThrow(/scan|opt-out/);
  });

  test("closes once the job is reported, the run ends, or its time is up", () => {
    const job = scanOf(day(0)).job as ScanJob;
    const asked = askForHandoff(ctx, { job: job.id, run: "run_4" });
    reportJob(ctx, job.id, { result: "blocked" }, day(0));
    expect(openHandoff(ctx, "run_4")).toBeUndefined();
    const late = askForHandoff(ctx, { job: job.id, run: "run_5" }, day(0));
    expect(expireHandoffs(ctx, {}, day(0, 12.1))).toBe(0);
    expect(expireHandoffs(ctx, {}, day(0, 13))).toBe(1);
    expect(openHandoff(ctx, "run_5")).toBeUndefined();
    expect(asked.taskId).not.toBe(late.taskId);
  });

  test("a blocked site a person opened is retried on the next run", () => {
    const job = scanOf(day(0)).job as ScanJob;
    reportJob(ctx, job.id, { result: "blocked" }, day(0));
    expect(scanOf(day(0, 14)).job).toBeNull();
    const [t] = openTasks();
    expect(retryBlockedSoon(ctx, t!.id)).toBe(true);
    expect((scanOf(day(0, 14)).job as ScanJob | null)?.broker.slug).toBe("formco");
  });
});
