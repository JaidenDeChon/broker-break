import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { and, desc, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import { audit } from "./audit";
import { autopilotOn, autopilotState } from "./autopilot";
import {
  blockedBotCheck,
  blockedCaptcha,
  blockedTask,
  type CaptchaReport,
  captchaEvidence,
  isStale,
  markCurrent,
} from "./captcha";
import { type BrokerEntry, coversJurisdiction } from "./catalog/schema";
import { LOCAL_DRAFT_VERSION } from "./catalog/sync";
import { noteSiteVisit } from "./connection-block";
import type { Context } from "./context";
import type { Db, Tx } from "./db";
import {
  type BlockAttempt,
  type BotCheck,
  broker,
  type ListingStatus,
  listing,
  person,
  REQUEST_RESULTS,
  type RequestResult,
  removalRequest,
  task,
} from "./db/schema";
import { PdError } from "./errors";
import { readEvidence } from "./evidence";
import { isFormOfCase, linkFailed, noteFormResult } from "./follow-ups";
import { newId } from "./ids";
import {
  addTask,
  type BrokerRow,
  DAY,
  entryOf,
  HOUR,
  type Ident,
  identifiersFor,
  leaseCutoff,
  leaseExpiry,
  parentSlugs,
  RETRY_AFTER_HOURS,
  type RunnerOptions,
  searchablePeople,
  setListingStatus,
  withEvidence,
} from "./job-common";
import { privacyLawOf } from "./jurisdictions";
import { canSendMail, getOptOutEmail, hasMailbox } from "./people";
import { resolveSetting } from "./settings-keys";

/**
 * Opt-out jobs. One per open listing, plus one per person for brokers nobody
 * can search (marketing data). Steps only a person can do (a phone call, a
 * letter, an account) become tasks instead of jobs, and a site that wants a
 * photo ID gets one only with the person's approval or the auto-send setting.
 */

/** Days to wait for removal before a recheck, when the catalog has no estimate. */
export const DEFAULT_TURNAROUND_DAYS = 7;
const TO_FILE: ListingStatus[] = ["found", "reappeared", "pending_approval"];
/** A request with one of these results covers a broker-wide opt-out until the broker's recheck_days pass. */
const COVERING: RequestResult[] = ["submitted", "awaiting_confirmation", "needs_human", "refused", "skipped"];
export const HUMAN_STEPS = ["captcha", "phone", "id_upload", "payment", "manual"] as const;
export type HumanStep = (typeof HUMAN_STEPS)[number];

export interface OptOutJob {
  id: string;
  kind: "optout";
  personId: string;
  listingId?: string;
  issuedAt: string;
  leaseExpiresAt: string;
  broker: {
    slug: string;
    name: string;
    domain: string;
    optOut: Omit<BrokerEntry["opt_out"], "needs" | "legal_basis">;
    notes?: string;
  };
  /** Only the fields this broker's form asks for. */
  fields: Record<string, string | string[]>;
  /** Files the job may upload, such as a redacted ID. Deleted after the report. */
  files?: { redactedId?: string };
  /** The person's state privacy law, when they have one: use `reason` where a form asks why. */
  legal?: { law: string; reason: string };
  playbook: string;
  report: string;
}

export interface OptOutCandidate {
  kind: "optout";
  personId: string;
  broker: BrokerRow;
  listing?: typeof listing.$inferSelect;
}

/** After this many failed sends in a row, an email opt-out goes to the person as a task instead. */
export const MAX_SEND_TRIES = 3;

/** An opt-out the app emails itself, from the person's own inbox. `fallback`: the site's form was blocked. */
export interface EmailCandidate {
  personId: string;
  broker: BrokerRow;
  listing?: typeof listing.$inferSelect;
  fallback: boolean;
}

export interface Skip {
  personId: string;
  broker?: string;
  reason: string;
}

/** A step in the catalog that only a person can do, so the whole opt-out goes to them. */
function personOnlyStep(entry: BrokerEntry): { step: HumanStep; say: string } | null {
  const o = entry.opt_out;
  if (o.method === "email") return { step: "manual", say: `Send the opt-out request by email to ${o.email}.` };
  if (o.method === "phone") return { step: "phone", say: `Call ${o.phone ?? "the number on the site"} to opt out.` };
  if (o.method === "mail") return { step: "manual", say: "This site takes opt-outs by letter only." };
  if (o.method === "account") return { step: "manual", say: "This opt-out runs in the person's own account." };
  // Work contact sites are keyed on a work email, which only the person knows; agents hold personal addresses.
  if (entry.category === "b2b") {
    return {
      step: "manual",
      say: "This site lists work contact details, found by work email address, so use the work address it may hold.",
    };
  }
  // Face search sites start from a photo of the person's face, which agents don't handle.
  if (entry.category === "face_search") {
    const id = o.steps.find((s) => s.action === "human" && s.task === "id_upload");
    return {
      step: "manual",
      say: id && "say" in id ? id.say : "This site's opt-out starts from a photo of the person's face.",
    };
  }
  for (const s of o.steps) {
    if (s.action === "human" && (s.task === "phone" || s.task === "payment")) return { step: s.task, say: s.say };
  }
  return null;
}

export function needsId(entry: BrokerEntry): boolean {
  return entry.opt_out.needs_id || entry.opt_out.steps.some((s) => s.action === "human" && s.task === "id_upload");
}

/** The permission message for sending a redacted ID. Always ends with where to turn asking off. */
export function idPermissionMessage(brokerName: string, hasId: boolean): string {
  return [
    `${brokerName} wants a copy of a photo ID before it removes this listing.`,
    hasId
      ? "Answer yes to send the redacted ID on file, or no to skip this site."
      : "There's no redacted ID on file yet: a photo of a driver's license or state ID with the ID number, address and barcode covered. Add one from the person's details on the dashboard (you can take the photo with your phone), then answer yes, or answer no to skip this site.",
    'You can let Broker Break send the redacted ID without asking: turn on the "optout.send_id_without_asking" setting.',
  ].join(" ");
}

export type Target = { personId: string; brokerSlug: string; listingId: string | null };
const sameTarget = (t: Target) =>
  and(
    eq(removalRequest.personId, t.personId),
    eq(removalRequest.brokerSlug, t.brokerSlug),
    t.listingId ? eq(removalRequest.listingId, t.listingId) : isNull(removalRequest.listingId),
  );
export const sameTaskTarget = (t: Target) =>
  and(
    eq(task.personId, t.personId),
    eq(task.brokerSlug, t.brokerSlug),
    t.listingId ? eq(task.listingId, t.listingId) : isNull(task.listingId),
  );

/** Fields a form can't do without. Aliases and relatives are extras. */
const OPTIONAL_NEEDS = new Set(["alias", "relative"]);

/**
 * Finds due opt-outs. With `queue`, opt-outs that need a person first get
 * their task (once); without it, this only reads.
 */
export function dueOptOuts(
  ctx: Context,
  opts: { personId?: string },
  now: Date,
  queue = false,
): { due: OptOutCandidate[]; skipped: Skip[]; emails: EmailCandidate[] } {
  const people = searchablePeople(ctx, opts.personId).ready;
  const brokers = ctx.db.select().from(broker).where(eq(broker.inCatalog, true)).all();
  const bySlug = new Map(brokers.map((b) => [b.slug, b]));
  const due: OptOutCandidate[] = [];
  const skipped: Skip[] = [];
  const emails: EmailCandidate[] = [];
  const stamp = now.toISOString();
  const auto = autopilotOn(ctx);

  for (const p of people) {
    /** `viaChild`: a parent company's opt-out filed because one of its brands listed the person. */
    const targets: { broker: BrokerRow; listing?: typeof listing.$inferSelect; viaChild?: boolean }[] = [];
    for (const l of ctx.db
      .select()
      .from(listing)
      // needs_human only for a block from an older pipeline, checked below.
      .where(and(eq(listing.personId, p.id), inArray(listing.status, [...TO_FILE, "needs_human"])))
      .all()) {
      const b = bySlug.get(l.brokerSlug);
      if (b) targets.push({ broker: b, listing: l });
    }
    for (const b of brokers) {
      // A site drafted on this machine is opted out only where someone was found, never household-wide.
      if (b.catalogVersion === LOCAL_DRAFT_VERSION) continue;
      if (!entryOf(b).search && coversJurisdiction(entryOf(b), p.jurisdiction)) {
        targets.push({ broker: b });
      }
    }
    const hasId = Boolean(p.idDocumentPath);
    const autoSendId = resolveSetting(ctx, "optout.send_id_without_asking", p.id);
    const optOutEmail = getOptOutEmail(ctx, p.id);
    const sendsMail = canSendMail(ctx, p.id);
    const onFile = new Set<string>(identifiersFor(ctx, p.id).map((i) => i.kind));
    if (optOutEmail) onFile.add("optout_email");

    // New targets are pushed while looping (a parent for its brand's listing), and the loop reaches them too.
    for (const { broker: b, listing: l, viaChild } of targets) {
      const entry = entryOf(b);
      const target: Target = { personId: p.id, brokerSlug: b.slug, listingId: l?.id ?? null };
      const requests = ctx.db
        .select()
        .from(removalRequest)
        .where(sameTarget(target))
        .orderBy(desc(removalRequest.issuedAt))
        .all();
      const last = requests[0];
      if (last && !last.finishedAt && last.issuedAt > leaseCutoff(now)) continue; // leased
      const openTasks = ctx.db
        .select({ kind: task.kind, pipeline: task.pipeline, requestId: task.requestId })
        .from(task)
        // A run waiting on a person (take_over) is about the agent's browser, not this opt-out.
        .where(and(sameTaskTarget(target), isNull(task.doneAt), ne(task.kind, "notice"), ne(task.kind, "take_over")))
        .all();
      const missing = entry.opt_out.needs.filter(
        (n) => n !== "listing_url" && !OPTIONAL_NEEDS.has(n) && !onFile.has(n),
      );
      // Emails go from the opt-out address, never the person's own, and only with what the site needs.
      const canEmail = sendsMail && Boolean(optOutEmail) && !missing.length;
      // A person handed an email the app couldn't send then (needs_human) isn't a send.
      const emailed = requests.filter((r) => r.method === "email" && r.result !== "needs_human");
      // Failed sends since anything else happened here (a person's task done by hand starts the count again).
      // An email handed to the person after failed sends belongs to that run of failures, so it isn't sent again.
      const sendTries = requests.findIndex(
        (r) => r.method !== "email" || (r.result !== "error" && r.result !== "needs_human"),
      );
      const failedSends = sendTries === -1 ? requests.length : sendTries;
      const sendDue = !emailed[0] || (failedSends < MAX_SEND_TRIES && retryDue(emailed[0], now));
      // A form the site blocked, with an address to write to instead: the app emails it, once
      // (again a day after a failed send), and the person's task for the block closes when it goes.
      const lastTry = requests.find((r) => r.method !== "email");
      if (canEmail && entry.opt_out.email && lastTry?.result === "blocked" && (!l || l.status === "needs_human")) {
        const retry = !emailed[0] || (emailed[0].result === "error" && sendDue);
        if (retry && openTasks.every((t) => t.kind === "captcha")) {
          emails.push({ personId: p.id, broker: b, ...(l ? { listing: l } : {}), fallback: true });
          continue;
        }
      }
      // Waiting on a person, unless it's only a block from an older pipeline: that's tried again now.
      // A site that now opts out through its parent never waits on a step for its own form.
      const viaItsParent = entry.opt_out.method === "parent";
      // An email the person was asked to send because the app couldn't then, and now can: the app
      // sends it, and the person's task closes when it goes.
      const appEmailsNow = entry.opt_out.method === "email" && canEmail && sendDue;
      const handedEmail = (requestId: string | null) =>
        appEmailsNow && requests.some((r) => r.id === requestId && r.method === "email" && r.result === "needs_human");
      const staleBlock = (t: (typeof openTasks)[number]) =>
        // A match nobody has confirmed yet is never filed, not even at the parent.
        (viaItsParent && t.kind !== "review_match") ||
        (t.kind === "captcha" && isStale(t) && blockedBy(requests, t.requestId)) ||
        (t.kind === "manual" && handedEmail(t.requestId));
      if (openTasks.some((t) => !staleBlock(t))) continue;
      const again = auto && l?.status === "needs_human" && tryAgain(last, entry, autoSendId && hasId, now);
      if (l?.status === "needs_human" && !viaItsParent && !again && !openTasks.some(staleBlock)) continue;
      // Blocked and refused attempts always leave a task or a final state; only errors retry.
      if (last?.result === "error" && !retryDue(last, now)) continue;
      if (!l) {
        // Broker-wide opt-outs are filed again every recheck_days.
        const covering = requests.find((r) => r.result && COVERING.includes(r.result) && !handedEmail(r.id));
        const coveredAt = covering && new Date(covering.submittedAt ?? covering.finishedAt!).getTime();
        // Filed for a brand's newer listing, the parent's opt-out goes again; viaParent only asks when none is newer.
        if (!viaChild && coveredAt && coveredAt + b.recheckDays * DAY > now.getTime()) continue;
      }

      if (entry.opt_out.method === "parent" && l) {
        const parent = b.parentSlug ? bySlug.get(b.parentSlug) : undefined;
        if (!parent || entryOf(parent).opt_out.method === "parent") {
          skipped.push({
            personId: p.id,
            broker: b.slug,
            reason: `opts out through ${b.parentSlug}, which isn't in the catalog or has no opt-out of its own`,
          });
          continue;
        }
        const via = viaParent(ctx, target, parent, l, now);
        if (via.state === "done") {
          if (queue) coverByParent(ctx, target, b, via.request, now);
        } else if (via.state === "none" && !targets.some((t) => t.broker.slug === parent.slug)) {
          targets.push({ broker: parent, viaChild: true });
        }
        continue;
      }

      // After repeated failed sends (a wrong server, a refused login), it's the person's task instead.
      if (entry.opt_out.method === "email" && canEmail && sendDue) {
        emails.push({ personId: p.id, broker: b, ...(l ? { listing: l } : {}), fallback: false });
        continue;
      }
      const human = personOnlyStep(entry);
      if (human) {
        if (queue) {
          // A retried block that now needs a person another way: the old puzzle task goes.
          settleStaleBlocks(ctx.db, target, null, stamp);
          queueHumanStep(ctx, target, b, human, stamp);
        }
        continue;
      }
      if (needsId(entry) && auto) {
        // The setup choice answers for every site. Without an ID to send, the site gets a letter if it takes mail.
        if (!(autoSendId && hasId)) {
          if (canEmail && entry.opt_out.email && sendDue) {
            emails.push({ personId: p.id, broker: b, ...(l ? { listing: l } : {}), fallback: true });
          } else if (queue && last?.result !== "skipped") leaveForId(ctx, target, b, hasId, stamp);
          continue;
        }
      } else if (needsId(entry)) {
        const answer = ctx.db
          .select({ decision: task.decision })
          .from(task)
          .where(and(sameTaskTarget(target), eq(task.kind, "approve")))
          .orderBy(desc(task.doneAt))
          .get();
        if (answer?.decision === "no") continue;
        if (!autoSendId && answer?.decision !== "yes") {
          if (queue) {
            settleStaleBlocks(ctx.db, target, null, stamp);
            askToSendId(ctx, target, b, l, hasId, stamp);
          }
          continue;
        }
        if (!hasId) {
          skipped.push({
            personId: p.id,
            broker: b.slug,
            reason:
              "needs a redacted ID on file; add one from the person's details on the dashboard or with pd person id set",
          });
          continue;
        }
      }
      if (missing.length) {
        const hint = missing.includes("optout_email")
          ? " (set the opt-out email with pd person edit --optout-email)"
          : "";
        skipped.push({ personId: p.id, broker: b.slug, reason: `the form needs ${missing.join(", ")}${hint}` });
        continue;
      }
      due.push({ kind: "optout", personId: p.id, broker: b, ...(l ? { listing: l } : {}) });
    }
  }
  // Parent companies first (one opt-out covers many brands), then tier.
  const parents = parentSlugs(brokers);
  due.sort(
    (a, b) =>
      Number(parents.has(b.broker.slug)) - Number(parents.has(a.broker.slug)) ||
      a.broker.tier - b.broker.tier ||
      a.broker.slug.localeCompare(b.broker.slug),
  );
  return { due, skipped, emails };
}

/** While switched on, a step no agent could do is tried again after this long: sites and their checks change. */
export const AUTO_RETRY_DAYS = 14;

/** Whether a listing left at such a step is filed again now. One nothing was ever filed for may be someone else's. */
function tryAgain(
  last: typeof removalRequest.$inferSelect | undefined,
  entry: BrokerEntry,
  sendsId: boolean,
  now: Date,
): boolean {
  if (!last?.finishedAt || personOnlyStep(entry)) return false;
  // Left for want of an ID, and the household has since chosen to send one.
  if (last.result === "skipped") return sendsId;
  return Date.parse(last.finishedAt) + AUTO_RETRY_DAYS * DAY <= now.getTime();
}

/** A site that wants an ID the household chose not to send: on record, and settled until that choice changes. */
function leaveForId(ctx: Context, t: Target, b: BrokerRow, hasId: boolean, stamp: string) {
  ctx.db.transaction((tx) => {
    const id = newId("opt");
    tx.insert(removalRequest)
      .values({
        id,
        ...t,
        method: entryOf(b).opt_out.method,
        agent: ctx.actor,
        issuedAt: stamp,
        finishedAt: stamp,
        result: "skipped",
        legalBasis: entryOf(b).opt_out.legal_basis,
      })
      .run();
    setListingStatus(tx, t.listingId, "needs_human", stamp);
    addTask(tx, stamp, { kind: "approve", ...t, requestId: id, notes: idPermissionMessage(b.name, hasId) });
    audit(tx, ctx.actor, "optout.no_id", "removal_request", id, { broker: b.slug });
  });
}

const retryDue = (r: typeof removalRequest.$inferSelect, now: Date) =>
  new Date(r.finishedAt!).getTime() <= now.getTime() - RETRY_AFTER_HOURS * HOUR;

/** Results of a parent company's opt-out that settle its brands' listings. */
const PARENT_SETTLES: RequestResult[] = ["submitted", "refused", "skipped"];

/**
 * Where a parent company's opt-out stands for a brand's listing. One in flight
 * (leased, waiting on its email link or on a person) is waited on, whichever
 * brand asked for it. A finished one settles a first sighting if it's within
 * the parent's recheck_days, and a listing still up after an earlier one only
 * if it was filed since.
 */
function viaParent(
  ctx: Context,
  t: Target,
  parent: BrokerRow,
  l: typeof listing.$inferSelect,
  now: Date,
): { state: "none" | "pending" } | { state: "done"; request: typeof removalRequest.$inferSelect } {
  const atParent = ctx.db
    .select()
    .from(removalRequest)
    .where(and(eq(removalRequest.personId, t.personId), eq(removalRequest.brokerSlug, parent.slug)))
    .orderBy(desc(removalRequest.issuedAt))
    .all();
  const latest = atParent[0];
  if (latest && !latest.finishedAt && latest.issuedAt > leaseCutoff(now)) return { state: "pending" };
  if (latest?.result === "awaiting_confirmation" || latest?.result === "needs_human") return { state: "pending" };
  const filedBefore = ctx.db
    .select({ id: removalRequest.id })
    .from(removalRequest)
    .where(and(sameTarget(t), eq(removalRequest.method, "parent")))
    .get();
  const since = filedBefore
    ? (l.statusChangedAt ?? l.firstSeen)
    : new Date(now.getTime() - parent.recheckDays * DAY).toISOString();
  const settled = atParent.find((r) => r.result && PARENT_SETTLES.includes(r.result));
  // An error, a block or a lapsed lease: filed again on the parent's own schedule.
  return settled && settled.issuedAt >= since ? { state: "done", request: settled } : { state: "none" };
}

/** A brand's listing settled by its parent's opt-out: sent (with a recheck here), or failed if the parent refused. */
function coverByParent(
  ctx: Context,
  t: Target,
  b: BrokerRow,
  parentRequest: typeof removalRequest.$inferSelect,
  now: Date,
) {
  const stamp = now.toISOString();
  const sent = parentRequest.result === "submitted";
  ctx.db.transaction((tx) => {
    const id = newId("opt");
    tx.insert(removalRequest)
      .values({
        id,
        ...t,
        method: "parent",
        agent: ctx.actor,
        issuedAt: stamp,
        finishedAt: stamp,
        result: parentRequest.result,
        ...(sent ? { submittedAt: stamp, dueBy: recheckDate(b, t.listingId, now) } : {}),
        legalBasis: parentRequest.legalBasis,
      })
      .run();
    // Any step left on the brand's own form (a block, a call, an ID to approve) is moot now.
    tx.update(task)
      .set({ doneAt: stamp, decision: sent ? "parent" : "parent_refused" })
      .where(and(sameTaskTarget(t), isNull(task.doneAt), ne(task.kind, "notice"), ne(task.kind, "take_over")))
      .run();
    setListingStatus(tx, t.listingId, sent ? "submitted" : "failed", stamp);
    audit(tx, ctx.actor, "optout.via_parent", "removal_request", id, {
      broker: b.slug,
      parentRequest: parentRequest.id,
      result: parentRequest.result,
    });
  });
}

/** What an opt-out rests on: the person's state privacy law where there is one, else the site's own policy. */
export function legalFor(
  ctx: Context,
  personId: string,
  entry: BrokerEntry,
): { basis: string; legal?: OptOutJob["legal"] } {
  const p = ctx.db.select({ jurisdiction: person.jurisdiction }).from(person).where(eq(person.id, personId)).get();
  const found = p && privacyLawOf(p.jurisdiction);
  const law = found && (!found.categories || found.categories.includes(entry.category)) ? found : undefined;
  return law
    ? { basis: "state_law", legal: { law: law.name, reason: law.reason } }
    : { basis: entry.opt_out.legal_basis };
}

function queueHumanStep(ctx: Context, t: Target, b: BrokerRow, human: { step: HumanStep; say: string }, stamp: string) {
  const entry = entryOf(b);
  const legal = legalFor(ctx, t.personId, entry);
  ctx.db.transaction((tx) => {
    const requestId = newId("opt");
    tx.insert(removalRequest)
      .values({
        id: requestId,
        ...t,
        method: entry.opt_out.method,
        agent: ctx.actor,
        issuedAt: stamp,
        finishedAt: stamp,
        result: "needs_human",
        legalBasis: legal.basis,
      })
      .run();
    setListingStatus(tx, t.listingId, "needs_human", stamp);
    const where = entry.opt_out.url ?? entry.opt_out.email ?? entry.opt_out.phone ?? b.domain;
    const taskId = addTask(tx, stamp, {
      kind: human.step,
      ...t,
      requestId,
      notes: `${b.name} needs a person for this opt-out. ${human.say} Start at ${where}.${legal.legal ? ` If asked why, say: "${legal.legal.reason}"` : ""} Mark the task done when it's sent, or skip it.`,
    });
    audit(tx, ctx.actor, "optout.human", "removal_request", requestId, { broker: b.slug, step: human.step, taskId });
  });
}

function askToSendId(
  ctx: Context,
  t: Target,
  b: BrokerRow,
  l: typeof listing.$inferSelect | undefined,
  hasId: boolean,
  stamp: string,
) {
  ctx.db.transaction((tx) => {
    if (l && l.status !== "pending_approval") setListingStatus(tx, l.id, "pending_approval", stamp);
    const taskId = addTask(tx, stamp, { kind: "approve", ...t, notes: idPermissionMessage(b.name, hasId) });
    audit(tx, ctx.actor, "optout.ask_id", "task", taskId, { broker: b.slug, personId: t.personId });
  });
}

/* Issuing ------------------------------------------------------------------ */

export function fieldsFor(
  ids: Ident[],
  needs: BrokerEntry["opt_out"]["needs"],
  extra: { listingUrl?: string; optOutEmail?: string },
) {
  const current = (kind: Ident["kind"]) => ids.filter((i) => i.kind === kind && i.current).map((i) => i.value);
  const fields: Record<string, string | string[]> = {};
  for (const need of needs) {
    if (need === "listing_url") {
      if (extra.listingUrl) fields.listing_url = extra.listingUrl;
    } else if (need === "optout_email") {
      if (extra.optOutEmail) fields.optout_email = extra.optOutEmail;
    } else if (need === "name") {
      const name = current("name")[0] ?? ids.find((i) => i.kind === "name")?.value;
      if (name) fields.name = name;
    } else if (need === "alias" || need === "relative") {
      const v = ids.filter((i) => i.kind === need).map((i) => i.value);
      if (v.length) fields[need] = v;
    } else {
      const v = current(need)[0];
      if (v) fields[need] = v;
    }
  }
  return fields;
}

/**
 * Sites that allow one opt-out per email address get a plus-address for every
 * listing after the first, like jane.optout+lst9q3m@example.com.
 */
function optOutEmailFor(ctx: Context, c: OptOutCandidate, entry: BrokerEntry): string | undefined {
  const email = getOptOutEmail(ctx, c.personId);
  if (!email || !entry.opt_out.one_per_email || !c.listing) return email;
  const first = ctx.db
    .select({ listingId: removalRequest.listingId })
    .from(removalRequest)
    .where(and(eq(removalRequest.personId, c.personId), eq(removalRequest.brokerSlug, c.broker.slug)))
    .orderBy(removalRequest.issuedAt, sql`rowid`)
    .get();
  if (!first || first.listingId === c.listing.id) return email;
  const [local, domain] = email.split("@");
  return `${local}+${c.listing.id.replace("_", "")}@${domain}`;
}

const filesRoot = (ctx: Context, opts: RunnerOptions) => opts.filesDir ?? join(ctx.paths.dataDir, "jobs");
const jobDir = (ctx: Context, jobId: string, opts: RunnerOptions) => join(filesRoot(ctx, opts), jobId);

/**
 * Deletes handed-out files (a redacted ID) whose job is reported, expired or
 * unknown. In a runner's own folder, loose files (screenshots that were never
 * reported) go too, so a page can't ask the browser to upload them later.
 * Runs before every job is handed out and after every opt-out report.
 */
export function sweepJobFiles(ctx: Context, now: Date, opts: RunnerOptions = {}) {
  const roots = [join(ctx.paths.dataDir, "jobs"), ...(opts.filesDir ? [opts.filesDir] : [])];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const path = join(root, entry.name);
      if (entry.isDirectory() && /^opt_[a-z0-9]+$/.test(entry.name)) {
        const req = ctx.db.select().from(removalRequest).where(eq(removalRequest.id, entry.name)).get();
        if (!req || req.finishedAt || req.issuedAt <= leaseCutoff(now)) rmSync(path, { recursive: true, force: true });
      } else if (root === opts.filesDir && entry.isFile()) {
        rmSync(path, { recursive: true, force: true });
      }
    }
  }
}

export function issueOptOut(ctx: Context, c: OptOutCandidate, now: Date, opts: RunnerOptions = {}): OptOutJob {
  const entry = entryOf(c.broker);
  const id = newId("opt");
  const ids = identifiersFor(ctx, c.personId);
  const listingUrl = c.listing ? ctx.vault.open(c.listing.urlSealed, "listing.url") : undefined;
  const fields = fieldsFor(ids, entry.opt_out.needs, {
    listingUrl,
    optOutEmail: optOutEmailFor(ctx, c, entry),
  });
  const { needs: _needs, legal_basis: _basis, ...optOut } = entry.opt_out;
  const legal = legalFor(ctx, c.personId, entry);

  let files: OptOutJob["files"];
  if (needsId(entry)) {
    const p = ctx.db.select().from(person).where(eq(person.id, c.personId)).get()!;
    const dir = jobDir(ctx, id, opts);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const ext = p.idDocumentPath!.replace(/\.sealed$/, "").match(/\.[a-z0-9]+$/)?.[0] ?? ".bin";
    const file = join(dir, `redacted-id${ext}`);
    writeFileSync(file, readEvidence(ctx, p.idDocumentPath!, c.personId), { mode: 0o600 });
    files = { redactedId: file };
  }

  ctx.db.transaction((tx) => {
    tx.insert(removalRequest)
      .values({
        id,
        personId: c.personId,
        brokerSlug: c.broker.slug,
        listingId: c.listing?.id ?? null,
        method: entry.opt_out.method,
        agent: ctx.actor,
        issuedAt: now.toISOString(),
        legalBasis: legal.basis,
      })
      .run();
    audit(tx, ctx.actor, "job.issue", "removal_request", id, {
      personId: c.personId,
      broker: c.broker.slug,
      listingId: c.listing?.id ?? null,
      handedOut: Object.keys(fields),
      redactedId: Boolean(files),
    });
  });

  return {
    id,
    kind: "optout",
    personId: c.personId,
    ...(c.listing ? { listingId: c.listing.id } : {}),
    issuedAt: now.toISOString(),
    leaseExpiresAt: leaseExpiry(now),
    broker: {
      slug: c.broker.slug,
      name: c.broker.name,
      domain: c.broker.domain,
      optOut,
      ...(entry.notes ? { notes: entry.notes } : {}),
    },
    fields,
    ...(files ? { files } : {}),
    ...(legal.legal ? { legal: legal.legal } : {}),
    playbook: "agents/skills/opt-out.md",
    report: `pd report ${id} --result submitted`,
  };
}

/* Reports ------------------------------------------------------------------ */

export { REQUEST_RESULTS };
/** What an agent may report for an opt-out; "skipped" is a person's answer. */
export const AGENT_RESULTS = REQUEST_RESULTS.filter((r) => r !== "skipped") as Exclude<RequestResult, "skipped">[];

export interface OptOutReport {
  result: Exclude<RequestResult, "skipped">;
  /** With blocked: a CAPTCHA the agent couldn't pass. */
  captcha?: CaptchaReport;
  /** With blocked: whose bot check it was, and what kind. */
  botCheck?: BotCheck;
  /** A reference number the site showed, if any. Letters, digits and - _ . # only. */
  confirmationRef?: string;
  /** Path to a screenshot of the confirmation page; stored encrypted. */
  evidence?: string;
  /** With needs_human: what the person has to do. */
  step?: HumanStep;
}

const REF = /^[A-Za-z0-9._#-]{1,64}$/;

/** When to recheck a request sent now: after the broker's usual turnaround. Broker-wide requests can't be rechecked. */
export function recheckDate(b: BrokerRow | undefined, listingId: string | null, now: Date): string | null {
  if (!listingId) return null;
  const turnaround = (b && entryOf(b).turnaround_days) || DEFAULT_TURNAROUND_DAYS;
  return new Date(now.getTime() + turnaround * DAY).toISOString();
}

export function reportOptOut(ctx: Context, jobId: string, report: OptOutReport, now: Date, opts: RunnerOptions = {}) {
  try {
    return recordOptOut(ctx, jobId, report, now, opts);
  } finally {
    // Whatever happened, the job's handed-out files are done with.
    rmSync(jobDir(ctx, jobId, opts), { recursive: true, force: true });
    sweepJobFiles(ctx, now);
  }
}

function recordOptOut(ctx: Context, jobId: string, report: OptOutReport, now: Date, opts: RunnerOptions) {
  const req = ctx.db.select().from(removalRequest).where(eq(removalRequest.id, jobId)).get();
  if (!req) throw new PdError("unknown_job", `No job ${jobId}.`);
  if (req.finishedAt) throw new PdError("already_reported", `Job ${jobId} was already reported.`);
  const target: Target = { personId: req.personId, brokerSlug: req.brokerSlug, listingId: req.listingId };
  const reissued = ctx.db
    .select({ id: removalRequest.id })
    .from(removalRequest)
    .where(and(sameTarget(target), gt(removalRequest.issuedAt, req.issuedAt)))
    .get();
  if (reissued) throw new PdError("lease_expired", `Job ${jobId} expired and was handed out again as ${reissued.id}.`);
  if (!(AGENT_RESULTS as readonly string[]).includes(report.result)) {
    throw new PdError("invalid_report", `result must be one of ${AGENT_RESULTS.join(", ")}.`);
  }
  if (report.confirmationRef !== undefined && !REF.test(report.confirmationRef)) {
    throw new PdError("invalid_report", "confirmationRef is a short code: letters, digits and - _ . # only.");
  }
  if (report.result === "needs_human" && !(report.step && (HUMAN_STEPS as readonly string[]).includes(report.step))) {
    throw new PdError("invalid_report", `needs_human needs a step: ${HUMAN_STEPS.join(", ")}.`);
  }
  const b = ctx.db.select().from(broker).where(eq(broker.slug, req.brokerSlug)).get()!;
  const entry = entryOf(b);
  const stamp = now.toISOString();
  const sent = report.result === "submitted" || report.result === "awaiting_confirmation";
  const where = entry.opt_out.url ?? b.domain;
  const tasks: string[] = [];
  const captcha = blockedCaptcha(report.result, report.captcha);
  const check = blockedBotCheck(report.result, report.botCheck);

  return withEvidence(
    ctx,
    [
      ...(report.evidence ? [{ ownerId: jobId, source: report.evidence }] : []),
      ...captchaEvidence(req.personId, captcha),
    ],
    (stored) => {
      ctx.db.transaction((tx) => {
        // A company's form is a step of its own case, which goes on by itself.
        const forCase = !req.listingId && isFormOfCase(tx, req, b);
        const earlier = settleStaleBlocks(tx, target, report.result, stamp);
        tx.update(removalRequest)
          .set({
            finishedAt: stamp,
            result: report.result,
            ...(sent ? { submittedAt: stamp } : {}),
            // Not confirmed yet: the recheck is scheduled once the link is clicked.
            ...(report.result === "submitted" ? { dueBy: recheckDate(b, req.listingId, now) } : {}),
            confirmationRef: report.confirmationRef ?? null,
            evidencePath: stored.get(jobId) ?? null,
          })
          .where(eq(removalRequest.id, jobId))
          .run();
        // Only a form on the site says anything about whether the site lets this connection in.
        if (req.method === "form") {
          noteSiteVisit(
            ctx,
            tx,
            { site: b.slug, result: report.result, step: report.step, check, issuedAt: req.issuedAt },
            stamp,
          );
        }
        if (sent) setListingStatus(tx, req.listingId, report.result as ListingStatus, stamp);
        if (report.result === "refused") setListingStatus(tx, req.listingId, "failed", stamp);
        // With a mailbox on file, a confirm-email job clicks the link; without one, the person does.
        if (forCase) noteFormResult(ctx, tx, { ...req, result: report.result }, b, report.result, now);
        else if (report.result === "awaiting_confirmation" && !hasMailbox(ctx, req.personId)) {
          tasks.push(askToClickLink(tx, { ...req, result: "awaiting_confirmation" }, b.name, stamp));
        }
        if (!forCase && (report.result === "needs_human" || report.result === "blocked")) {
          const step: HumanStep = report.result === "blocked" ? "captcha" : report.step!;
          // Blocked again after a retry: the new card keeps the story of the old one.
          const blockedAgain = (site: string, notes: string, at: string) => {
            const f = blockedTask(site, notes, captcha, stored.get(req.personId), at, "blocked", check);
            return { ...f, attempts: [...earlier, ...f.attempts] };
          };
          setListingStatus(tx, req.listingId, "needs_human", stamp);
          const notes = `${b.name}'s opt-out stopped at a step only a person can do (${step}). Finish it at ${where}, then mark this task done, or skip it.`;
          tasks.push(
            addTask(tx, stamp, {
              kind: step,
              ...target,
              requestId: jobId,
              ...(report.result === "blocked" ? blockedAgain(b.name, notes, stamp) : { notes }),
            }),
          );
        }
        audit(tx, ctx.actor, "job.report", "removal_request", jobId, {
          broker: b.slug,
          result: report.result,
          ...(check ? { check } : {}),
          hasRef: Boolean(report.confirmationRef),
          tasks: tasks.length,
        });
      });
      return { job: jobId, result: report.result, listingId: req.listingId, tasks };
    },
    opts,
  );
}

const blockedBy = (requests: (typeof removalRequest.$inferSelect)[], id: string | null) =>
  requests.some((r) => r.id === id && r.result === "blocked");

/**
 * An opt-out tried again because its block was from an older pipeline: its old
 * CAPTCHA task is closed now that there's a newer answer. After an error the
 * task stays, marked current, so it isn't retried right away again.
 */
function settleStaleBlocks(tx: Tx | Db, target: Target, result: string | null, stamp: string): BlockAttempt[] {
  const stale = tx
    .select({ id: task.id, pipeline: task.pipeline, attempts: task.attempts })
    .from(task)
    .where(and(sameTaskTarget(target), eq(task.kind, "captcha"), isNull(task.doneAt)))
    .all()
    .filter(isStale);
  for (const t of stale) {
    if (result === "error") markCurrent(tx, t.id, stamp);
    else tx.update(task).set({ doneAt: stamp, decision: "retried" }).where(eq(task.id, t.id)).run();
  }
  return result === "error" ? [] : stale.flatMap((t) => t.attempts);
}

/**
 * The opt-out went through: a person finished its step by hand, or a
 * confirmation link was clicked. Counts as sent, with a recheck after the turnaround.
 */
export function markSent(tx: Tx, requestId: string, now: Date) {
  const req = tx.select().from(removalRequest).where(eq(removalRequest.id, requestId)).get();
  if (!req) return;
  const b = tx.select().from(broker).where(eq(broker.slug, req.brokerSlug)).get();
  tx.update(removalRequest)
    .set({ result: "submitted", submittedAt: now.toISOString(), dueBy: recheckDate(b, req.listingId, now) })
    .where(eq(removalRequest.id, requestId))
    .run();
  setListingStatus(tx, req.listingId, "submitted", now.toISOString());
}

/** A person chose not to do the step. A listing is marked failed; a broker-wide opt-out waits until recheck_days. */
export function markSkippedByPerson(tx: Tx, requestId: string, now: Date) {
  const req = tx.select().from(removalRequest).where(eq(removalRequest.id, requestId)).get();
  if (!req) return;
  tx.update(removalRequest)
    .set({ result: "skipped", finishedAt: now.toISOString() })
    .where(eq(removalRequest.id, requestId))
    .run();
  setListingStatus(tx, req.listingId, "failed", now.toISOString());
}

/** A task for the person to click a confirmation link themselves. */
export function askToClickLink(tx: Tx, req: typeof removalRequest.$inferSelect, brokerName: string, stamp: string) {
  if (autopilotState(tx) === "on") {
    // Nobody clicks it, so the opt-out isn't in yet: filed again later, or by the letter of its case.
    tx.update(removalRequest)
      .set({ result: "needs_human", finishedAt: stamp })
      .where(eq(removalRequest.id, req.id))
      .run();
    setListingStatus(tx, req.listingId, "needs_human", stamp);
    linkFailed(tx, req.id, stamp);
  }
  return addTask(tx, stamp, {
    kind: "manual",
    personId: req.personId,
    brokerSlug: req.brokerSlug,
    listingId: req.listingId,
    requestId: req.id,
    notes: `${brokerName} sent a confirmation email to the opt-out address. Open it and click the link, then mark this task done, or skip it.`,
  });
}
