import { eq, isNull } from "drizzle-orm";
import { audit, requirePerson } from "./audit";
import { AUTOPILOT_KEY, type AutopilotState, autopilotState } from "./autopilot";
import { requestDraftTx } from "./catalog/manage";
import type { Context } from "./context";
import type { Tx } from "./db";
import { broker, removalRequest, task } from "./db/schema";
import { answerDraft } from "./drafts";
import { lastMailCheck, lastMailSend } from "./email-threads";
import { settleStep } from "./job-common";
import { askToClickLink } from "./optouts";
import { getMailbox, getOptOutEmail, listPeople } from "./people";
import { setSetting } from "./settings";

/**
 * Turning Broker Break on or off, by a person only. On: everything that was
 * waiting on someone is settled now by the setup choices and becomes a record,
 * and from the next tick the app does the rest by itself. Off: nothing is
 * searched, filed or sent until it's turned on again, and what's in progress
 * picks up where it was.
 */
export function setAutopilot(ctx: Context, on: boolean, now = new Date()) {
  requirePerson(ctx.actor, on ? "switch Broker Break on" : "switch Broker Break off");
  const settled = ctx.db.transaction((tx) => {
    setSetting(tx, AUTOPILOT_KEY, on);
    return on ? settleQuestions(tx, now.toISOString()) : 0;
  });
  audit(ctx.db, ctx.actor, on ? "autopilot.on" : "autopilot.off", "settings", AUTOPILOT_KEY, { settled });
  return { ...autopilotStatus(ctx), settled };
}

/** Every open question gets its automatic answer. */
function settleQuestions(tx: Tx, stamp: string): number {
  const open = tx.select().from(task).where(isNull(task.doneAt)).all();
  for (const t of open) {
    settleStep(tx, t, stamp);
    const site = t.brokerSlug ? tx.select().from(broker).where(eq(broker.slug, t.brokerSlug)).get() : undefined;
    if (t.kind === "draft_review") answerDraft(tx, t.brokerSlug, true, stamp);
    if (t.kind === "new_broker" && site && !site.inCatalog && !site.draftStatus) requestDraftTx(tx, site.slug, stamp);
    const req = t.requestId
      ? tx.select().from(removalRequest).where(eq(removalRequest.id, t.requestId)).get()
      : undefined;
    // Someone was asked to click an emailed link: that opt-out isn't in yet.
    if (req?.result === "awaiting_confirmation") askToClickLink(tx, req, site?.name ?? req.brokerSlug, stamp);
  }
  return open.length;
}

/** What still keeps a person from being covered. Said once on the setup screen, never as something to come back to. */
export type AutopilotGap = "no_consent" | "no_inbox" | "inbox_reads_only" | "inbox_problem" | "sending_problem";

export interface AutopilotStatus {
  state: AutopilotState;
  people: { personId: string; gaps: AutopilotGap[] }[];
}

export function autopilotStatus(ctx: Context): AutopilotStatus {
  const people = listPeople(ctx).map((p) => {
    const gaps: AutopilotGap[] = [];
    if (!p.active) gaps.push("no_consent");
    const box = getMailbox(ctx, p.id);
    if (!box || !getOptOutEmail(ctx, p.id)) gaps.push("no_inbox");
    else if (!box.send) gaps.push("inbox_reads_only");
    if (box && lastMailCheck(ctx, p.id)?.ok === false) gaps.push("inbox_problem");
    if (box?.send && lastMailSend(ctx, p.id)?.ok === false) gaps.push("sending_problem");
    return { personId: p.id, gaps };
  });
  return { state: autopilotState(ctx.db), people };
}
