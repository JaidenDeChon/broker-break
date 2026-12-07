import {
  bridgeLeaseMs,
  type Context,
  getDiscordSetup,
  getSmsSetup,
  holdLease,
  queueHumanSteps,
  readCredential,
  readDiscordToken,
  readTwilioCredentials,
  restApi,
  syncDiscord,
  syncSms,
  twilioApi,
} from "@broker-break/core";

/**
 * Discord and text messages, run by the dashboard itself once they're set up
 * there, so nothing else has to be started. A separate discord or sms service
 * (compose profiles) takes the same lease, so only one of them runs a bridge
 * at a time. Each pass reads the setup again: saving a new token or channel
 * takes effect on the next pass.
 */

export interface BridgeOptions {
  discordEverySeconds?: number;
  smsEverySeconds?: number;
}

/** Runs one bridge's pass when it's set up and this process holds its lease. */
export async function bridgePass(ctx: Context, which: "discord" | "sms", owner: string, ttlMs: number) {
  if (which === "discord") {
    if (!getDiscordSetup(ctx) || !readCredential(ctx, "discord_token")) return null;
    if (!holdLease(ctx, "discord", owner, ttlMs)) return null;
    const c = { ...ctx, actor: "discord" };
    queueHumanSteps(c);
    return syncDiscord(c, restApi(readDiscordToken(ctx)));
  }
  if (!getSmsSetup(ctx) || !readCredential(ctx, "twilio")) return null;
  if (!holdLease(ctx, "sms", owner, ttlMs)) return null;
  const c = { ...ctx, actor: "sms" };
  queueHumanSteps(c);
  return syncSms(c, twilioApi(readTwilioCredentials(ctx)));
}

/** Starts both bridges. Returns a stop function. Passes of one bridge never overlap. */
export function startBridges(ctx: Context, opts: BridgeOptions = {}) {
  const owner = `serve:${process.pid}:${crypto.randomUUID()}`;
  const timers = (
    [
      ["discord", Math.max(10, opts.discordEverySeconds ?? 30)],
      ["sms", Math.max(15, opts.smsEverySeconds ?? 60)],
    ] as const
  ).map(([which, seconds]) => {
    let running = false;
    return setInterval(async () => {
      if (running) return;
      running = true;
      try {
        await bridgePass(ctx, which, owner, bridgeLeaseMs(seconds * 1000));
      } catch (e) {
        console.error(`${which}: ${(e as Error).message}`);
      } finally {
        running = false;
      }
    }, seconds * 1000);
  });
  return () => {
    for (const t of timers) clearInterval(t);
  };
}
