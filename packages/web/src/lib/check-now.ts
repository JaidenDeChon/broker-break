import type { CheckState, Status } from "./api";
import { dateTime } from "./utils";

/**
 * What the line under the Overview header says: where a pressed Check now
 * stands, or that agents are paused, with Run anyway. Kept apart from the
 * component so the choice can be tested.
 */

export type CheckTone = "working" | "ran" | "idle" | "problem";

export interface CheckLine {
  tone: CheckTone;
  text: string;
  /** Offer Run anyway, which lifts the pause that sites blocking this connection put on agents. */
  runAnyway?: boolean;
}

export interface CheckLineInput {
  /** The press or the follow-up failed. */
  error?: string | null;
  /** The press is on its way to the server. */
  starting?: boolean;
  /** Why the press didn't start a tick, as the server answered. */
  startReason?: string;
  pressed?: boolean;
  /** A tick is going (pressing again would only follow it). */
  busy?: boolean;
  /** The pressed tick has ended. */
  ended?: boolean;
  last?: CheckState["last"];
  /** An agent run is going; the live run banner says so. */
  runLive?: boolean;
  /** From /status: set while agents are paused. */
  paused?: Status["connectionPaused"];
}

function pausedText(paused: NonNullable<Status["connectionPaused"]>) {
  const test = paused.test ? "the next check" : dateTime(paused.nextTestAt);
  return `Agents are paused: several sites in a row blocked this internet connection. One site is tried as a test at ${test}. The notice under Waiting on you says what helps.`;
}

export function checkLine(i: CheckLineInput): CheckLine | null {
  if (i.error) return { tone: "problem", text: `Couldn't check: ${i.error}` };
  if (i.starting) return { tone: "working", text: "Starting a check…" };
  if (i.startReason === "stopped") {
    return { tone: "problem", text: "The scheduler has stopped. Restart Broker Break to check again." };
  }
  // Whenever agents are paused, pressed or not, so it's there after a reload too.
  if (i.paused && !i.busy) return { tone: "problem", text: pausedText(i.paused), runAnyway: true };
  if (i.ended) {
    if (!i.last) return { tone: "idle", text: "The check finished." };
    const { kind, message, reason } = i.last.outcome;
    // The check itself says agents are paused: offer Run anyway even if /status hasn't caught up.
    return { tone: kind, text: message, runAnyway: reason === "connection_paused" };
  }
  if (i.pressed && !i.runLive) {
    return {
      tone: "working",
      text:
        i.startReason === "already_running"
          ? "A check was already going. Waiting for it to see what's due…"
          : "Checking mail and what's due…",
    };
  }
  return null;
}
