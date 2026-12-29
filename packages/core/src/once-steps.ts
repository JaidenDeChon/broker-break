import { eq } from "drizzle-orm";
import carrierData from "../data/carriers.json";
import stepData from "../data/once-steps.json";
import platformData from "../data/platforms.json";
import { audit, requirePerson } from "./audit";
import type { Context } from "./context";
import { task } from "./db/schema";
import { PdError } from "./errors";
import { getPerson } from "./people";
import { isAbroad } from "./places";
import { getSetting, setSetting } from "./settings";
import { completeTask } from "./tasks";
import { DROP_SETTING, RESULTS_ABOUT_YOU_SETTING } from "./web-jobs";

/**
 * One-time steps only a person can do, because each needs their own signed-in
 * account, browser or phone: phone companies, apps and shops they use, ad
 * opt-outs, Do Not Call and the like. It's a reference list on one page. A
 * person may tick a step off once; nothing here ever makes a task, a reminder,
 * a message or a badge. Credit freezes have their own list (freeze.ts).
 *
 * Adapted from f-ck_data_brokers (MIT), see THIRD_PARTY_NOTICES.md.
 */

export const ONCE_GROUPS = [
  "calls_mail",
  "browser",
  "search",
  "state",
  "identity",
  "ad_device",
  "carrier",
  "platform",
] as const;
export type OnceGroup = (typeof ONCE_GROUPS)[number];
export const ONCE_MARKS = ["done", "not_mine"] as const;
export type OnceMark = (typeof ONCE_MARKS)[number];

export interface OnceStep {
  id: string;
  group: OnceGroup;
  title: string;
  /** What it does, in plain words. */
  what: string;
  link: string;
  /** Other pages for the same company, like where to delete the account. */
  more?: { label: string; link: string }[];
  /** The states it's for; null for everyone. */
  states: string[] | null;
  /** What this person's state says about it, where that is known. */
  stateNote?: { note: string; source: string };
  source: string;
  /** When the page was last read; null when that date isn't known. */
  checked: string | null;
}

export interface Carrier {
  id: string;
  name: string;
  country: "us" | "ca";
  brands?: string[];
  email?: string;
  /** The subject the company asks for on its own page. */
  subject?: string;
  steps: { id: string; title: string; what: string; link: string }[];
  source: string;
  checked: string;
}

export interface Platform {
  id: string;
  name: string;
  email?: string;
  privacyUrl?: string;
  deleteUrl?: string;
  exportUrl?: string;
  source: string;
  checked: string;
}

type GeneralStep = Omit<OnceStep, "states" | "stateNote"> & {
  states?: string[];
  /** Its page is only for people in the US. */
  usOnly?: boolean;
  /** Countries it's for besides those states (places.ts). */
  places?: string[];
  stateNotes?: Record<string, { note: string; source: string }>;
};

export const CARRIERS = carrierData.carriers as Carrier[];
export const PLATFORMS = platformData.platforms as Platform[];
const GENERAL_STEPS = stepData.steps as GeneralStep[];

export interface Accounts {
  carriers: string[];
  platforms: string[];
}

type Marks = Record<string, { mark: OnceMark; at: string } | null>;

/** Which companies a person uses says a lot about them, so it's all sealed, in one setting per person. */
const STATE = "once.state";
const STATE_CONTEXT = "settings.once_state";
interface OnceState {
  accounts: Accounts;
  marks: Marks;
}

function readState(ctx: Context, personId: string): OnceState {
  const sealed = getSetting<string>(ctx.db, STATE, personId);
  return sealed
    ? (JSON.parse(ctx.vault.open(sealed, STATE_CONTEXT)) as OnceState)
    : { accounts: { carriers: [], platforms: [] }, marks: {} };
}

const writeState = (ctx: Context, personId: string, state: OnceState) =>
  setSetting(ctx.db, STATE, ctx.vault.seal(JSON.stringify(state), STATE_CONTEXT), personId);

const carrierSteps = (c: Carrier): OnceStep[] =>
  c.steps.map((s) => ({
    ...s,
    id: `carrier:${c.id}:${s.id}`,
    group: "carrier",
    states: null,
    source: c.source,
    checked: c.checked,
  }));

/** One step per company, on its own privacy page. Companies without a page get only a letter. */
function platformSteps(p: Platform): OnceStep[] {
  const pages = [
    { label: `${p.name}'s privacy page`, link: p.privacyUrl },
    { label: "Download a copy of your data", link: p.exportUrl },
    { label: "Delete the account", link: p.deleteUrl },
  ].flatMap(({ label, link }) => (link ? [{ label, link }] : []));
  const [first, ...rest] = pages;
  if (!first) return [];
  const more = rest.filter((page) => page.link !== first.link);
  return [
    {
      id: `platform:${p.id}`,
      group: "platform",
      title: `Check your privacy choices at ${p.name}`,
      what: p.privacyUrl
        ? `Where ${p.name} takes privacy requests, such as to stop selling or sharing your data or to delete it.`
        : `Where ${p.name} lets you get a copy of your data or delete your account.`,
      link: first.link,
      ...(more.length ? { more } : {}),
      states: null,
      source: p.source,
      checked: p.checked,
    },
  ];
}

const chosen = <T extends { id: string }>(all: readonly T[], ids: readonly string[]) =>
  all.filter((x) => ids.includes(x.id));

/** The steps that apply to someone: their state's, and those of the companies they said they use. */
function stepsFor(jurisdiction: string, accounts: Accounts): OnceStep[] {
  const applies = (s: GeneralStep) =>
    isAbroad(jurisdiction)
      ? s.places?.includes(jurisdiction) || (!s.states && !s.usOnly)
      : !s.states || s.states.includes(jurisdiction);
  const general = GENERAL_STEPS.filter(applies).map(
    ({ stateNotes, states, usOnly: _usOnly, places: _places, ...s }): OnceStep => {
      const stateNote = stateNotes?.[jurisdiction];
      return { ...s, states: states ?? null, ...(stateNote ? { stateNote } : {}) };
    },
  );
  return [
    ...general,
    ...chosen(CARRIERS, accounts.carriers).flatMap(carrierSteps),
    ...chosen(PLATFORMS, accounts.platforms).flatMap(platformSteps),
  ];
}

/**
 * Two steps that web-jobs.ts also asks about once, as a task. The setting
 * holds that task's id. An answer in either place counts in both, so nobody is
 * asked for a step they already ticked off here.
 */
const ASKED_ELSEWHERE: Record<string, string> = {
  results_about_you: RESULTS_ABOUT_YOU_SETTING,
  ca_drop: DROP_SETTING,
};
/** Kept in place of a task id when a step was answered here before it was ever asked. */
const ANSWERED_HERE = "answered_in_once_steps";

function setupTask(ctx: Context, personId: string, stepId: string) {
  const setting = ASKED_ELSEWHERE[stepId];
  const id = setting && getSetting<string>(ctx.db, setting, personId);
  return id ? ctx.db.select().from(task).where(eq(task.id, id)).get() : undefined;
}

function markFromTask(ctx: Context, personId: string, stepId: string) {
  const t = setupTask(ctx, personId, stepId);
  if (!t?.doneAt || (t.decision !== "done" && t.decision !== "skip")) return null;
  return { mark: t.decision === "done" ? ("done" as const) : ("not_mine" as const), at: t.doneAt };
}

/** Answers the same step's task, or keeps it from being asked. */
function settleSetupTask(ctx: Context, personId: string, stepId: string, mark: OnceMark, now: Date) {
  const setting = ASKED_ELSEWHERE[stepId];
  if (!setting) return;
  const t = setupTask(ctx, personId, stepId);
  if (t && !t.doneAt) completeTask(ctx, t.id, { decision: mark === "done" ? "done" : "skip" }, now);
  else if (!getSetting(ctx.db, setting, personId)) setSetting(ctx.db, setting, ANSWERED_HERE, personId);
}

/** The page's whole content: the steps, what the person uses, and what they can pick from. */
export function listOnceSteps(ctx: Context, personId: string) {
  const { jurisdiction } = getPerson(ctx, personId, { reveal: false });
  const { accounts, marks } = readState(ctx, personId);
  return {
    steps: stepsFor(jurisdiction, accounts).map((s) => {
      const m = s.id in marks ? marks[s.id] : markFromTask(ctx, personId, s.id);
      return { ...s, state: m?.mark ?? null, markedAt: m?.at ?? null };
    }),
    accounts,
    choices: {
      carriers: CARRIERS.map(({ id, name, country, brands, email }) => ({
        id,
        name,
        country,
        brands: brands ?? [],
        letter: Boolean(email),
      })),
      platforms: PLATFORMS.map(({ id, name, email }) => ({ id, name, letter: Boolean(email) })),
    },
    /** Phone companies the list can't help with yet, because their privacy pages couldn't be read. */
    missingCarriers: carrierData.missing,
  };
}

/** Ticks a step off, says it isn't theirs, or (null) takes that back. Only people do this. */
export function markOnceStep(
  ctx: Context,
  personId: string,
  id: string,
  mark: OnceMark | null,
  now = new Date(),
): ReturnType<typeof listOnceSteps> {
  requirePerson(ctx.actor, "tick off a one-time step");
  if (mark !== null && !ONCE_MARKS.includes(mark)) {
    throw new PdError("invalid_mark", `A step is marked ${ONCE_MARKS.join(" or ")}, or null.`);
  }
  const { jurisdiction } = getPerson(ctx, personId, { reveal: false });
  const state = readState(ctx, personId);
  const step = stepsFor(jurisdiction, state.accounts).find((s) => s.id === id);
  if (!step) throw new PdError("step_not_found", "That step isn't on this person's list.");
  ctx.db.transaction(() => {
    writeState(ctx, personId, {
      ...state,
      marks: { ...state.marks, [id]: mark ? { mark, at: now.toISOString() } : null },
    });
    if (mark) settleSetupTask(ctx, personId, id, mark, now);
    // The step's id can name a company they use, so the log gets only its group.
    audit(ctx.db, ctx.actor, "once_step.mark", "person", personId, { group: step.group, mark });
  });
  return listOnceSteps(ctx, personId);
}

function checkIds(kind: AccountKind, known: readonly { id: string }[], ids: readonly string[]) {
  const unknown = ids.find((id) => !known.some((k) => k.id === id));
  if (unknown !== undefined) {
    throw new PdError(`unknown_${kind}`, `That ${kind} isn't on the list.`, { field: `${kind}s` });
  }
  return [...new Set(ids)].sort();
}

/** Says which phone companies and platforms are theirs. A list left out stays as it was. */
export function setAccounts(ctx: Context, personId: string, input: Partial<Accounts>) {
  requirePerson(ctx.actor, "say which companies someone uses");
  getPerson(ctx, personId, { reveal: false });
  const state = readState(ctx, personId);
  const accounts: Accounts = {
    carriers: input.carriers ? checkIds("carrier", CARRIERS, input.carriers) : state.accounts.carriers,
    platforms: input.platforms ? checkIds("platform", PLATFORMS, input.platforms) : state.accounts.platforms,
  };
  writeState(ctx, personId, { ...state, accounts });
  audit(ctx.db, ctx.actor, "once_step.accounts", "person", personId, {
    carriers: accounts.carriers.length,
    platforms: accounts.platforms.length,
  });
  return listOnceSteps(ctx, personId);
}

export type AccountKind = "carrier" | "platform";

export interface AccountLetterTarget {
  /** Stays the same for good, so a letter is never sent twice: "carrier:bell". */
  key: string;
  name: string;
  email: string;
  subject?: string;
  kind: AccountKind;
}

/** The person's own phone companies and platforms that publish an email address for privacy requests. */
export function accountLetterTargets(ctx: Context, personId: string): AccountLetterTarget[] {
  getPerson(ctx, personId, { reveal: false });
  const { accounts } = readState(ctx, personId);
  const targets = (kind: AccountKind, all: readonly (Carrier | Platform)[], ids: readonly string[]) =>
    chosen(all, ids).flatMap((c) =>
      c.email
        ? [
            {
              key: `${kind}:${c.id}`,
              name: c.name,
              email: c.email,
              ...("subject" in c && c.subject ? { subject: c.subject } : {}),
              kind,
            },
          ]
        : [],
    );
  return [...targets("carrier", CARRIERS, accounts.carriers), ...targets("platform", PLATFORMS, accounts.platforms)];
}

/** "CPNI" is a US term for a phone company's records of how you use its service. */
const CPNI = " (my customer proprietary network information, or CPNI)";

const carrierText = (name: string, us: boolean) =>
  [
    `I am a customer of ${name}. Please keep my account and my service as they are, along with anything you need to provide the service, bill me or meet a legal duty.`,
    "Please stop selling and sharing my personal information. Please also stop using it for targeted advertising, or in any advertising, marketing, analytics or insights program, including one I was placed in by default.",
    `Please do not use my call records, my location or anything else your network holds about how I use it to market to me or to anyone else. Treat this as my opt-out from that use${us ? CPNI : ""}. I withdraw any consent I gave to those uses.`,
    "Please take me off your telemarketing, direct mail, marketing email and text lists, and leave my information out of anything you sell, license or share with other companies.",
    "Please apply this to every line and service on my account, and confirm what you changed.",
  ].join("\n\n");

const platformText = (name: string) =>
  [
    `I have, or may have, an account with ${name}. Please keep it open, and keep what I store in it.`,
    "Please delete the personal information you hold about me outside that account, such as information you got from other companies, other websites and apps, or other people.",
    "Please also stop selling or sharing my personal information, and stop using it for targeted advertising. I withdraw any consent I gave to those uses.",
    "Please confirm what you changed. If you hold nothing of this kind, please tell me that.",
  ].join("\n\n");

/**
 * What a letter to someone's own phone company or platform asks for. It keeps
 * the account and names no law, so it's true for anyone, wherever they live.
 */
export function accountLetterText(kind: AccountKind, name: string): string {
  if (kind === "platform") return platformText(name);
  return carrierText(name, CARRIERS.find((c) => c.name === name)?.country === "us");
}
