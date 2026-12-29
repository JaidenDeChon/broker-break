import type { Context } from "./context";
import { getSetting } from "./settings";

/** Whether the household switched Broker Break on. Nothing new leaves the machine until it is. */
export const autopilotOn = (ctx: Context): boolean => getSetting<boolean>(ctx.db, "autopilot.on") === true;
