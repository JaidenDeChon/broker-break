import { describeAgent } from "./agent-config";
import { audit } from "./audit";
import type { Context } from "./context";
import { credentialSource } from "./credentials";
import { getDiscordSetup } from "./discord";
import { listPeople } from "./people";
import { getSetting, setSetting } from "./settings";
import { getSmsSetup } from "./sms";

/**
 * What first-time setup still needs, for the dashboard's setup wizard. Each
 * part says whether it's done, whether in the dashboard or before it (by the
 * installer or pd), so the wizard can skip what's ready.
 * Never a secret or a household phone number or address, only whether one is
 * set. The Twilio number texts come from is shown, so it can be edited.
 */
export function setupProgress(ctx: Context) {
  const agent = describeAgent(ctx).current;
  const people = listPeople(ctx);
  const discord = getDiscordSetup(ctx);
  const sms = getSmsSetup(ctx);
  return {
    agent: { done: !agent.problem, problem: agent.problem },
    people: { done: people.length > 0, count: people.length },
    inbox: {
      done: people.length > 0 && people.every((p) => p.hasOptOutEmail && p.hasMailbox),
      withOptOutEmail: people.filter((p) => p.hasOptOutEmail).length,
      withMailbox: people.filter((p) => p.hasMailbox).length,
    },
    discord: {
      done: Boolean(discord) && credentialSource(ctx, "discord_token") !== null,
      token: credentialSource(ctx, "discord_token"),
      channelId: discord?.channelId ?? null,
      allowedUserIds: discord?.allowedUserIds ?? [],
    },
    sms: {
      done: Boolean(sms) && credentialSource(ctx, "twilio") !== null,
      credentials: credentialSource(ctx, "twilio"),
      from: sms?.from ?? null,
      numbers: sms?.to.length ?? 0,
    },
    breachWatch: { done: credentialSource(ctx, "hibp_key") !== null, key: credentialSource(ctx, "hibp_key") },
    finishedAt: getSetting<string>(ctx.db, FINISHED_KEY) ?? null,
  };
}

const FINISHED_KEY = "setup.finished_at";

/** Records that someone went through the wizard to the end. */
export function finishSetup(ctx: Context, now = new Date()) {
  setSetting(ctx.db, FINISHED_KEY, now.toISOString());
  audit(ctx.db, ctx.actor, "setup.finish", "settings", FINISHED_KEY);
  return setupProgress(ctx);
}

/**
 * A short lease, so only one process runs a loop that mustn't run twice (the
 * Discord and text bridges: the dashboard's, or a separate service). True when
 * `owner` holds it now; it lapses `ttlMs` after the holder last renewed it.
 */
/** How long a bridge's lease lasts: three passes, and never under five minutes, so a slow pass (rate limits) keeps it. */
export const bridgeLeaseMs = (passMs: number) => Math.max(passMs * 3, 5 * 60_000);

export function holdLease(ctx: Context, name: string, owner: string, ttlMs: number, now = new Date()): boolean {
  const key = `lease.${name}`;
  return ctx.db.transaction(
    (tx) => {
      const held = getSetting<{ owner: string; until: string }>(tx, key);
      if (held && held.owner !== owner && Date.parse(held.until) > now.getTime()) return false;
      setSetting(tx, key, { owner, until: new Date(now.getTime() + ttlMs).toISOString() });
      return true;
      // Immediate: two processes asking at once queue for the write lock instead of one failing.
    },
    { behavior: "immediate" },
  );
}
