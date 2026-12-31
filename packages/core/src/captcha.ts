import { existsSync, readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import { and, eq, isNull } from "drizzle-orm";
import { audit, requirePerson } from "./audit";
import type { Context } from "./context";
import type { Db, Tx } from "./db";
import { type BlockAttempt, type BotCheck, message, type TaskCaptcha, task } from "./db/schema";
import { PdError } from "./errors";
import { readEvidence, requireRunFile } from "./evidence";
import { deleteSetting, getSetting, setSetting } from "./settings";
import { resolveSetting } from "./settings-keys";

/**
 * CAPTCHAs (AGENTS.md rule 3). For a simple picture puzzle the agent gets two
 * tries, answered by the household's local vision model when one is set up,
 * otherwise by the agent's own model. When both fail, the report carries what
 * the puzzle asked, the answers tried and a picture of the first puzzle, and
 * the person gets that with the task.
 */

/**
 * Bump this whenever a change should help agents past bot checks or CAPTCHAs
 * (browser setup, CAPTCHA steps, pacing). Blocked searches and opt-outs from an
 * older pipeline are then tried again right away, and their tasks updated.
 *
 * 1: two tries at simple picture CAPTCHAs, with the local vision model.
 * 2: full Chromium, headed on a virtual screen, without the automation flag;
 *    cookies kept between runs; jobs paced.
 * 3: the browser runs on Patchright, which leaves out the automation traces
 *    plain Playwright shows (41 of 44 test visits got real pages, against 25).
 * 4: ad walls are hidden as they come up, without the agent having to ask.
 */
export const UNBLOCK_PIPELINE = 4;

/** How many answers an agent may try on simple picture CAPTCHAs. */
export const CAPTCHA_TRIES = 2;

export const CAPTCHA_KINDS = ["text", "pick_images", "checkbox", "other"] as const;
/** A checkbox check ("Verify you are human") gets one tick: ticking it again only looks more like a program. */
export const CHECKBOX_TRIES = 1;

/** Whose bot check turned the agent away. human is HUMAN Security (PerimeterX); site is the site's own. */
export const BOT_CHECK_VENDORS = [
  "cloudflare",
  "human",
  "datadome",
  "akamai",
  "kasada",
  "imperva",
  "aws_waf",
  "recaptcha",
  "hcaptcha",
  "site",
  "unknown",
] as const;

/**
 * What the check asked. invisible: a "checking your browser" page that never
 * let us through. blocked_page: an access-denied page with nothing to do.
 * email_wall: the site wanted an email address before it would show results;
 * agents never give one (AGENTS.md rule 12). ad_wall: it wanted an ad watched
 * first, and hiding its box didn't bring the results (rule 13).
 */
export const BOT_CHECK_KINDS = [
  "invisible",
  "checkbox",
  "picture",
  "press_hold",
  "slider",
  "blocked_page",
  "login_wall",
  "email_wall",
  "ad_wall",
  "other",
] as const;

const VENDOR_NAMES: Record<BotCheck["vendor"], string> = {
  cloudflare: "Cloudflare",
  human: "HUMAN (PerimeterX)",
  datadome: "DataDome",
  akamai: "Akamai",
  kasada: "Kasada",
  imperva: "Imperva",
  aws_waf: "AWS WAF",
  recaptcha: "reCAPTCHA",
  hcaptcha: "hCaptcha",
  site: "the site's own check",
  unknown: "an unknown check",
};

const KIND_NAMES: Record<BotCheck["kind"], string> = {
  invisible: 'a "checking your browser" page',
  checkbox: "a checkbox",
  picture: "a picture puzzle",
  press_hold: "press and hold",
  slider: "a slider",
  blocked_page: "an access-denied page",
  login_wall: "a sign-in wall",
  email_wall: "a request for an email address before it shows results (the agent never gives one)",
  ad_wall:
    "an ad to watch before it shows results (the agent can, if you allow it under Settings > The agent's browser)",
  other: "a check",
};

/**
 * Blocks no person can pass in the agent's browser, so the agent skips the
 * site at once instead of handing it over and waiting (wait_for_person
 * refuses them), and why, in words. An access-denied page turns the
 * connection away whoever is at the keyboard; agents never give an email
 * address (AGENTS.md rule 12) or sign in, and nobody is asked to watch ads.
 */
export const SKIPPED_BLOCKS: Partial<Record<BotCheck["kind"], string>> = {
  blocked_page: "the site blocked the connection",
  email_wall: "the site wanted an email address",
  login_wall: "the site wanted a sign-in",
  ad_wall: "the site wanted an ad watched first",
};

/** Walls that are the site's own, whoever the agent named. Said wherever only `who` shows. */
const OWN_WALLS: Partial<Record<BotCheck["kind"], string>> = {
  email_wall: "the site's email wall",
  ad_wall: "the site's ad wall",
};

/** A bot check in words: whose it was and what it asked, and why the agent skipped it without asking a person. */
export const botCheckWords = (c: BotCheck): { who: string; what: string; skipped?: string } => ({
  who: OWN_WALLS[c.kind] ?? VENDOR_NAMES[c.vendor],
  what: KIND_NAMES[c.kind],
  ...(SKIPPED_BLOCKS[c.kind] ? { skipped: SKIPPED_BLOCKS[c.kind] } : {}),
});

/** The newest bot check a task's attempts name, in words, or null. */
export function blockedBy(attempts: BlockAttempt[]) {
  const check = attempts.findLast((a) => a.check)?.check;
  return check ? botCheckWords(check) : null;
}

/** A reported bot check, checked; only a blocked report carries one. */
export function blockedBotCheck(result: string, c: unknown): BotCheck | undefined {
  if (c === undefined || c === null) return undefined;
  if (result !== "blocked") throw new PdError("invalid_report", "Only a blocked report carries a botCheck.");
  const r = c as Partial<BotCheck>;
  if (!(BOT_CHECK_VENDORS as readonly string[]).includes(r.vendor as string)) {
    throw new PdError("invalid_report", `botCheck.vendor is one of ${BOT_CHECK_VENDORS.join(", ")}.`);
  }
  if (!(BOT_CHECK_KINDS as readonly string[]).includes(r.kind as string)) {
    throw new PdError("invalid_report", `botCheck.kind is one of ${BOT_CHECK_KINDS.join(", ")}.`);
  }
  return { vendor: r.vendor as BotCheck["vendor"], kind: r.kind as BotCheck["kind"] };
}

/** What an agent reports about a CAPTCHA it couldn't pass. */
export interface CaptchaReport {
  /**
   * text: type what the picture shows. pick_images: pick squares. checkbox: a
   * "Verify you are human" box, ticked once. other: a kind the agent doesn't try.
   */
  kind: (typeof CAPTCHA_KINDS)[number];
  /** What the puzzle asked, as the site worded it, like "Select all squares with crosswalks". */
  prompt: string;
  /** The answers tried, in words, like "squares 2, 5 and 7". Empty when it wasn't tried. */
  tries?: string[];
  /** A screenshot of the first puzzle only; stored encrypted. */
  picture?: string;
}

const MAX_TEXT = 200;
/** Words from a site or an agent, made safe to show in one line of a message. */
const oneLine = (s: string) =>
  s
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/[*_`~|>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TEXT);

export type CheckedCaptcha = Omit<TaskCaptcha, "picture"> & { picture?: string };

/** Checks a reported CAPTCHA. Returns it cleaned; `picture` is still the agent's file. */
export function checkCaptcha(c: unknown): CheckedCaptcha {
  const r = c as Partial<CaptchaReport> | null;
  if (!r || typeof r !== "object") throw new PdError("invalid_report", "captcha is an object.");
  if (!(CAPTCHA_KINDS as readonly string[]).includes(r.kind as string)) {
    throw new PdError("invalid_report", `captcha.kind is one of ${CAPTCHA_KINDS.join(", ")}.`);
  }
  if (typeof r.prompt !== "string" || !oneLine(r.prompt)) {
    throw new PdError("invalid_report", "captcha.prompt is what the puzzle asked.");
  }
  const tries = r.tries ?? [];
  if (
    !Array.isArray(tries) ||
    tries.length > CAPTCHA_TRIES ||
    tries.some((t) => typeof t !== "string" || !oneLine(t))
  ) {
    throw new PdError("invalid_report", `captcha.tries holds up to ${CAPTCHA_TRIES} answers, in words.`);
  }
  if (r.kind === "other" && tries.length) {
    throw new PdError("invalid_report", "Only text and pick_images CAPTCHAs are tried (AGENTS.md rule 3).");
  }
  if (r.kind === "checkbox" && tries.length > CHECKBOX_TRIES) {
    throw new PdError("invalid_report", "A checkbox check gets one tick (AGENTS.md rule 3).");
  }
  if (r.picture !== undefined && typeof r.picture !== "string") {
    throw new PdError("invalid_report", "captcha.picture is a file path.");
  }
  return {
    kind: r.kind as TaskCaptcha["kind"],
    prompt: oneLine(r.prompt),
    tries: tries.map(oneLine),
    ...(r.picture ? { picture: r.picture } : {}),
  };
}

/** A reported CAPTCHA, checked; only a blocked report carries one. */
export function blockedCaptcha(result: string, c: unknown) {
  if (c === undefined || c === null) return undefined;
  if (result !== "blocked") throw new PdError("invalid_report", "Only a blocked report carries a captcha.");
  return checkCaptcha(c);
}

/** The CAPTCHA in plain English, for a task's notes and its message. */
export function describeCaptcha(site: string, c: TaskCaptcha): string {
  if (c.kind === "checkbox") {
    const box = `${site} showed a "${c.prompt}" checkbox.`;
    return c.tries.length
      ? `${box} The agent ticked it once, and the site didn't let it through. Open the site and tick it yourself.`
      : `${box} The agent didn't try it.`;
  }
  const asked = `${site} showed a CAPTCHA: "${c.prompt}".`;
  const [first, second] = c.tries;
  if (!first) {
    return c.kind === "other"
      ? `${asked} It's a kind the agent doesn't try, so it needs you.`
      : `${asked} The agent didn't try it.`;
  }
  const again = second
    ? ` It tried a new puzzle with "${second}", and that failed too.`
    : " It didn't get a second puzzle to try.";
  const picture = c.picture ? " The dashboard and Discord show a picture of the first puzzle." : "";
  return `${asked} The agent answered "${first}", and the site said that was wrong.${again}${picture} That puzzle has expired, so open the site and do a new one yourself.`;
}

/**
 * What a task made by a block records: the CAPTCHA (with its stored picture)
 * and the pipeline. `notes` is the task's own text, with the CAPTCHA added.
 */
export function blockedTask(
  site: string,
  notes: string,
  c: CheckedCaptcha | undefined,
  storedPicture: string | undefined,
  stamp: string,
  result: BlockAttempt["result"] = "blocked",
  check?: BotCheck,
) {
  const captcha: TaskCaptcha | null = c
    ? { kind: c.kind, prompt: c.prompt, tries: c.tries, ...(storedPicture ? { picture: storedPicture } : {}) }
    : null;
  const attempt: BlockAttempt = {
    at: stamp,
    pipeline: UNBLOCK_PIPELINE,
    result,
    ...(c ? { captcha: { kind: c.kind, tries: c.tries } } : {}),
    ...(check ? { check } : {}),
  };
  return {
    notes: captcha ? `${describeCaptcha(site, captcha)} ${notes}` : notes,
    captcha,
    pipeline: UNBLOCK_PIPELINE,
    attempts: [attempt],
  };
}

/** The attempts a task keeps: enough to tell the story, not a log. */
const MAX_ATTEMPTS = 20;
const withAttempt = (old: BlockAttempt[] | undefined, add: BlockAttempt[]) =>
  [...(old ?? []), ...add].slice(-MAX_ATTEMPTS);

/**
 * A task already open for a block, blocked again: it takes the newest CAPTCHA
 * and pipeline. When that changes what it says, its messages are marked
 * replaced so Discord and SMS post the new version.
 */
export function refreshBlockedTask(
  tx: Tx,
  taskId: string,
  fields: ReturnType<typeof blockedTask>,
  stamp: string,
): string | undefined {
  const old = tx
    .select({ pipeline: task.pipeline, captcha: task.captcha, attempts: task.attempts })
    .from(task)
    .where(eq(task.id, taskId))
    .get();
  // Only a newer pipeline, or a first CAPTCHA, changes the card: a daily retry under the same one
  // would otherwise post the person a new message every day.
  const update = Boolean(fields.captcha) && (!old?.captcha || (old && isStale(old)));
  const attempts = withAttempt(old?.attempts, fields.attempts);
  tx.update(task)
    .set(update ? { ...fields, attempts, retrySoon: false } : { pipeline: fields.pipeline, attempts, retrySoon: false })
    .where(eq(task.id, taskId))
    .run();
  if (update) {
    tx.update(message)
      .set({ supersededAt: stamp })
      .where(and(eq(message.taskId, taskId), isNull(message.supersededAt)))
      .run();
  }
  // The picture nobody points at any more: the one replaced, or the new one that wasn't used.
  return update ? old?.captcha?.picture : fields.captcha?.picture;
}

/** Marks a task tried under this pipeline (the try ended in an error) without changing what it says. */
export function markCurrent(tx: Tx | Db, taskId: string, stamp: string) {
  const old = tx.select({ attempts: task.attempts }).from(task).where(eq(task.id, taskId)).get();
  const attempts = withAttempt(old?.attempts, [{ at: stamp, pipeline: UNBLOCK_PIPELINE, result: "error" }]);
  tx.update(task).set({ pipeline: UNBLOCK_PIPELINE, attempts }).where(eq(task.id, taskId)).run();
}

/** Blocked under an older pipeline, so worth trying again now. */
export const isStale = (t: { pipeline: number | null }) => (t.pipeline ?? 0) < UNBLOCK_PIPELINE;

/** Evidence for a reported CAPTCHA picture: sealed under the person, so it goes when they do. */
export const captchaEvidence = (personId: string, c?: { picture?: string }) =>
  c?.picture ? [{ ownerId: personId, source: c.picture }] : [];

/** A task's CAPTCHA picture, for the dashboard and Discord. */
export function captchaPicture(ctx: Context, t: { personId: string | null; captcha: TaskCaptcha | null }) {
  if (!t.captcha?.picture || !t.personId) throw new PdError("not_found", "This task has no CAPTCHA picture.");
  const ext = extname(t.captcha.picture.replace(/\.sealed$/, "")).slice(1);
  return {
    bytes: readEvidence(ctx, t.captcha.picture, t.personId),
    type: IMAGE_TYPES[ext] ?? "application/octet-stream",
    name: `captcha.${ext || "png"}`,
  };
}

export function taskCaptchaPicture(ctx: Context, taskId: string) {
  const t = ctx.db.select().from(task).where(eq(task.id, taskId)).get();
  if (!t) throw new PdError("task_not_found", `No task ${taskId}.`);
  const pic = captchaPicture(ctx, t);
  audit(ctx.db, ctx.actor, "captcha.picture.view", "task", taskId);
  return pic;
}

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

/** What a task shows of its CAPTCHA: everything but the stored path. */
export const publicCaptcha = (c: TaskCaptcha | null) =>
  c ? { kind: c.kind, prompt: c.prompt, tries: c.tries, hasPicture: Boolean(c.picture) } : null;

/* What agents are told ----------------------------------------------------- */

/** Handed out with every job: how many tries the agent gets, and who answers. */
export function captchaPolicy(ctx: Context) {
  const on = resolveSetting(ctx, "captcha.agent_tries");
  const model = getCaptchaModel(ctx);
  return {
    tries: on ? CAPTCHA_TRIES : 0,
    /** local_model: ask with ask_captcha_model (pd captcha ask). yourself: answer from the screenshot. */
    answeredBy: on ? (model ? "local_model" : "yourself") : "nobody",
  } as const;
}

/** Handed out with every job. watch: the agent may watch an ad a site won't show its results without. skip: it reports the site blocked. */
export const adWallPolicy = (ctx: Context) => (resolveSetting(ctx, "agent.watch_ads") ? "watch" : "skip");

/* The local vision model --------------------------------------------------- */

const MODEL_KEY = "captcha.local_model";
/** The compose service from the captcha-model profile. */
export const DEFAULT_MODEL_URL = "http://ollama:11434";
/** Small enough for a laptop's CPU, and reads text and photos well. About 3.2 GB. */
export const SUGGESTED_MODEL = "qwen2.5vl:3b";

export interface CaptchaModel {
  /** An Ollama model name with vision, like qwen2.5vl:3b. */
  model: string;
  /** Where Ollama listens: the compose service, or Ollama on this computer. */
  baseUrl: string;
}

export const getCaptchaModel = (ctx: Context) => getSetting<CaptchaModel>(ctx.db, MODEL_KEY) ?? null;

const MODEL_NAME = /^[a-z0-9][a-z0-9._/-]{0,100}(:[a-z0-9._-]{1,60})?$/i;

/** Only a person picks the model and where it runs: the agent's picture goes there. */
export function setCaptchaModel(ctx: Context, m: CaptchaModel) {
  requirePerson(ctx.actor, "choose the CAPTCHA model");
  const model = m.model.trim();
  if (!MODEL_NAME.test(model))
    throw new PdError("invalid_model", "That isn't an Ollama model name.", { field: "model" });
  let url: URL;
  try {
    url = new URL(m.baseUrl.trim() || DEFAULT_MODEL_URL);
  } catch {
    throw new PdError("invalid_url", "Ollama's address isn't a URL.", { field: "baseUrl" });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PdError("invalid_url", "Ollama's address starts with http:// or https://.", { field: "baseUrl" });
  }
  const saved = { model, baseUrl: url.origin };
  setSetting(ctx.db, MODEL_KEY, saved);
  audit(ctx.db, ctx.actor, "captcha.model.set", "settings", MODEL_KEY, saved);
  return describeCaptchaModel(ctx);
}

export function clearCaptchaModel(ctx: Context) {
  requirePerson(ctx.actor, "remove the CAPTCHA model");
  deleteSetting(ctx.db, MODEL_KEY);
  audit(ctx.db, ctx.actor, "captcha.model.clear", "settings", MODEL_KEY);
  return describeCaptchaModel(ctx);
}

export function describeCaptchaModel(ctx: Context) {
  return {
    model: getCaptchaModel(ctx),
    suggested: { model: SUGGESTED_MODEL, baseUrl: DEFAULT_MODEL_URL, size: "about 3.2 GB" },
    agentTries: resolveSetting(ctx, "captcha.agent_tries"),
  };
}

function requireModel(ctx: Context): CaptchaModel {
  const m = getCaptchaModel(ctx);
  if (!m) {
    throw new PdError(
      "no_captcha_model",
      "No local CAPTCHA model is set up. Choose one under Settings > CAPTCHAs, or answer from the screenshot yourself.",
    );
  }
  return m;
}

/** Whether Ollama answers and has the model. */
export async function captchaModelStatus(ctx: Context, fetchImpl: typeof fetch = fetch) {
  const m = requireModel(ctx);
  try {
    const res = await fetchImpl(`${m.baseUrl}/api/tags`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return { reachable: false, installed: false, message: `Ollama answered ${res.status}.` };
    const names = (((await res.json()) as { models?: { name: string }[] }).models ?? []).map((x) => x.name);
    const installed = names.some((n) => n === m.model || n === `${m.model}:latest`);
    return {
      reachable: true,
      installed,
      message: installed ? `Ready: ${m.model} is downloaded.` : `${m.model} isn't downloaded yet.`,
    };
  } catch {
    return {
      reachable: false,
      installed: false,
      message: `Can't reach Ollama at ${m.baseUrl}. Turn on "Run Broker Break's own Ollama" above, or start your own.`,
    };
  }
}

/** Downloads the model into Ollama. Takes minutes; resolves when it's done. */
export async function pullCaptchaModel(ctx: Context, fetchImpl: typeof fetch = fetch) {
  requirePerson(ctx.actor, "download the CAPTCHA model");
  const m = requireModel(ctx);
  audit(ctx.db, ctx.actor, "captcha.model.pull", "settings", MODEL_KEY, { model: m.model });
  let res: Response;
  try {
    res = await fetchImpl(`${m.baseUrl}/api/pull`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: m.model, stream: false }),
      signal: AbortSignal.timeout(2 * 3_600_000),
    });
  } catch {
    throw new PdError("ollama_unreachable", `Can't reach Ollama at ${m.baseUrl}.`);
  }
  const out = (await res.json().catch(() => ({}))) as { status?: string; error?: string };
  if (!res.ok || out.error) {
    throw new PdError("ollama_error", `Ollama couldn't download ${m.model}: ${out.error ?? res.status}.`);
  }
  return { model: m.model, done: true };
}

const MAX_PICTURE = 5 * 1024 * 1024;

const ASK = (prompt: string) =>
  [
    "This picture is a CAPTCHA puzzle from a website. Its instructions say:",
    `"${prompt}"`,
    "Answer with only what to enter or pick, nothing else.",
    "For characters, give them exactly, without spaces.",
    "For a grid of squares, number them left to right, top to bottom, starting at 1, and give the numbers separated by commas, like: 2, 5, 7.",
  ].join("\n");

/**
 * Asks the local model to answer a CAPTCHA from a screenshot of it. Only the
 * picture and the puzzle's own words are sent, to the household's own Ollama.
 * With `filesDir` (a run's own folder), the picture has to be in it.
 */
export async function askCaptchaModel(
  ctx: Context,
  input: { picture: string; prompt: string; filesDir?: string },
  fetchImpl: typeof fetch = fetch,
) {
  const m = requireModel(ctx);
  if (!resolveSetting(ctx, "captcha.agent_tries")) {
    throw new PdError("captcha_tries_off", "The household turned off the agent's CAPTCHA tries. Report blocked.");
  }
  const prompt = oneLine(input.prompt);
  if (!prompt) throw new PdError("invalid_input", "Give the puzzle's instructions as prompt.");
  const ext = extname(input.picture).slice(1).toLowerCase();
  if (!IMAGE_TYPES[ext]) throw new PdError("invalid_input", "The picture is a .png, .jpg or .webp screenshot.");
  if (!existsSync(input.picture)) throw new PdError("evidence_missing", "The picture file doesn't exist.");
  requireRunFile(input.picture, input.filesDir);
  if (statSync(input.picture).size > MAX_PICTURE) throw new PdError("invalid_input", "The picture is over 5 MB.");
  let res: Response;
  try {
    res = await fetchImpl(`${m.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: m.model,
        stream: false,
        options: { temperature: 0 },
        messages: [{ role: "user", content: ASK(prompt), images: [readFileSync(input.picture).toString("base64")] }],
      }),
      signal: AbortSignal.timeout(180_000),
    });
  } catch {
    throw new PdError("ollama_unreachable", `Can't reach the CAPTCHA model at ${m.baseUrl}. Answer it yourself.`);
  }
  const out = (await res.json().catch(() => ({}))) as { message?: { content?: string }; error?: string };
  const answer = oneLine(out.message?.content ?? "");
  if (!res.ok || !answer) {
    throw new PdError("ollama_error", `The CAPTCHA model didn't answer${out.error ? `: ${out.error}` : ""}.`);
  }
  audit(ctx.db, ctx.actor, "captcha.ask", "settings", MODEL_KEY, { model: m.model });
  return { answer, model: m.model };
}

/* The retry ladder ----------------------------------------------------------- */

export interface LadderStep {
  step: string;
  /** done; skipped (didn't apply); waiting (on the person now); later (happens on its own when it can). */
  state: "done" | "skipped" | "waiting" | "later";
  detail: string;
  at?: string;
}

type LadderTask = {
  kind: string;
  createdAt: string;
  doneAt: string | null;
  closedWhy?: string | null;
  decision: string | null;
  pipeline: number | null;
  attempts: BlockAttempt[];
};

/** Tasks a block made: every hand search, and puzzle tasks from a blocked opt-out. */
const fromBlock = (t: LadderTask) =>
  t.kind === "search" || (t.kind === "captcha" && (t.pipeline !== null || t.attempts.length > 0));

/**
 * How far a blocked site has come along the steps for getting past it, for a
 * task's card: the visit, the two CAPTCHA tries, the handoff, and the retry
 * after a newer pipeline. Null for tasks no block made.
 */
export function blockLadder(t: LadderTask): LadderStep[] | null {
  if (!fromBlock(t)) return null;
  const blocked = t.attempts.filter((a) => a.result === "blocked");
  const first = t.attempts[0];
  const withCaptcha = [...t.attempts].reverse().find((a) => a.captcha);
  const tries = withCaptcha?.captcha?.tries ?? [];
  const check = blockedBy(t.attempts);
  const by = check ? ` By ${check.who}: ${check.what}.` : "";
  const lastCheck = t.attempts.findLast((a) => a.check)?.check;
  const emailWall = lastCheck?.kind === "email_wall";
  const skipped = lastCheck ? SKIPPED_BLOCKS[lastCheck.kind] : undefined;
  const noTry = emailWall
    ? "No puzzle: the site wanted an email address before it would show results, and the agent never gives one."
    : !withCaptcha
      ? "No picture puzzle to answer: a bot check or login wall the agent can't get past."
      : withCaptcha.captcha!.kind === "other"
        ? "A kind of CAPTCHA the agent doesn't try, like press-and-hold."
        : "Tries were turned off in Settings > CAPTCHAs.";
  const tryStep = (n: 0 | 1): LadderStep => {
    const answer = tries[n];
    if (withCaptcha?.captcha?.kind === "checkbox") {
      return n === 0 && answer
        ? { step: "CAPTCHA try 1", state: "done", detail: "Ticked the checkbox once; the site didn't let it through." }
        : { step: `CAPTCHA try ${n + 1}`, state: "skipped", detail: n === 1 ? "A checkbox gets one tick." : noTry };
    }
    if (answer)
      return { step: `CAPTCHA try ${n + 1}`, state: "done", detail: `Answered "${answer}"; the site said no.` };
    if (n === 1 && tries[0]) return { step: "CAPTCHA try 2", state: "skipped", detail: "No second puzzle came up." };
    return { step: `CAPTCHA try ${n + 1}`, state: "skipped", detail: noTry };
  };
  const retried = t.attempts.find((a) => first && a.pipeline > first.pipeline);
  const gotThrough = t.decision === "agent_searched" || t.decision === "retried";
  const handoff: LadderStep = skipped
    ? {
        step: "Handed to you",
        state: "skipped",
        detail: `Skipped without asking you, because ${skipped}: nobody can get past that in the agent's browser.`,
      }
    : {
        step: "Handed to you",
        state: t.doneAt ? "done" : "waiting",
        detail: t.doneAt
          ? gotThrough
            ? "Not needed in the end: the agent got through."
            : t.decision === "emailed"
              ? "Not needed in the end: the app emailed the site instead."
              : t.decision === "parent"
                ? "Not needed in the end: the opt-out went through its parent site."
                : t.decision === "parent_refused"
                  ? "Closed: the opt-out goes through its parent site, which refused it."
                  : t.decision === "moot"
                    ? `Not needed in the end. ${t.closedWhy ?? ""}`.trim()
                    : "You answered it."
          : "Waiting on you. The agent keeps trying on its own too.",
        at: t.createdAt,
      };
  return [
    {
      step: "The agent visited the site",
      state: "done",
      detail:
        (blocked.length > 1
          ? `Turned away ${blocked.length} times.`
          : first
            ? "Turned away."
            : "Turned away, before Broker Break kept a record of each try.") + by,
      at: first?.at ?? t.createdAt,
    },
    tryStep(0),
    tryStep(1),
    handoff,
    retried || gotThrough
      ? {
          step: "Tried again after an update",
          state: "done",
          detail: gotThrough ? "Got through." : "Still blocked.",
          ...(retried ? { at: retried.at } : t.doneAt ? { at: t.doneAt } : {}),
        }
      : {
          step: "Tried again after an update",
          state: "later",
          detail: "Happens on its own when Broker Break gets a better way past blocks.",
        },
  ];
}

/* What blocks the agent ---------------------------------------------------- */

/**
 * Each site's latest block across the household, newest first: whose bot
 * check, what kind, and under which pipeline. Re-run after a change to see
 * what it fixed (docs/bot-blocking-plan.md, step 1). No personal values.
 */
export function blockSummary(ctx: Context) {
  const rows = ctx.db.select({ site: task.brokerSlug, doneAt: task.doneAt, attempts: task.attempts }).from(task).all();
  const sites = new Map<string, { attempts: BlockAttempt[]; open: number }>();
  for (const r of rows) {
    if (!r.site || !r.attempts.length) continue;
    const s = sites.get(r.site) ?? { attempts: [], open: 0 };
    s.attempts.push(...r.attempts);
    if (!r.doneAt) s.open++;
    sites.set(r.site, s);
  }
  return [...sites]
    .map(([site, s]) => {
      const sorted = s.attempts.sort((a, b) => a.at.localeCompare(b.at));
      const last = sorted.at(-1)!;
      return {
        site,
        at: last.at,
        pipeline: last.pipeline,
        result: last.result,
        check: sorted.findLast((a) => a.check)?.check ?? null,
        openTasks: s.open,
      };
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}
