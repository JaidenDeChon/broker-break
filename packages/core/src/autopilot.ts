import type { Context } from "./context";
import type { Db, Tx } from "./db";
import { getSetting } from "./settings";

/**
 * The one switch. A household sets Broker Break up once and turns this on;
 * from then on it searches, files, writes letters, answers and checks again
 * by itself, and asks nobody anything (AGENTS.md, "Set up once").
 *
 * - on: everything runs. What used to be a question is settled by the setup
 *   choices, and what no agent can do is skipped, recorded and tried another way.
 * - off: a person turned it off. Nothing is searched, filed or sent.
 * - unset: an install from before the switch, or one still in setup. It works
 *   as it did, so an update never starts new sending by itself.
 */
export const AUTOPILOT_KEY = "autopilot.on";
export type AutopilotState = "on" | "off" | "unset";

export function autopilotState(db: Db | Tx): AutopilotState {
  const on = getSetting<boolean>(db, AUTOPILOT_KEY);
  return on === undefined ? "unset" : on ? "on" : "off";
}

/** Whether the household switched Broker Break on. Nothing new leaves the machine until it is. */
export const autopilotOn = (ctx: Context): boolean => autopilotState(ctx.db) === "on";
/** Whether a person switched everything off. */
export const autopilotOff = (ctx: Context): boolean => autopilotState(ctx.db) === "off";
