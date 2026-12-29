import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { recentEvents } from "../src/audit";
import { type Context, initialize, openContext } from "../src/context";
import { credentialSource, forgetCredential, readCredential, saveCredential } from "../src/credentials";
import { readDiscordToken, setDiscordSetup } from "../src/discord";
import { addPerson, setMailbox, setOptOutEmail } from "../src/people";
import { clearPersonSetting, listUserSettings, resolveSetting, setUserSetting } from "../src/settings-keys";
import { finishSetup, holdLease, setupProgress } from "../src/setup";
import { readTwilioCredentials } from "../src/sms";
import { tempPaths } from "./helpers";

let paths: ReturnType<typeof tempPaths>;
let ctx: Context;
const NO_ENV = {
  PD_DISCORD_TOKEN_FILE: "/nonexistent",
  PD_TWILIO_FILE: "/nonexistent",
  PD_HIBP_KEY_FILE: "/nonexistent",
};
const TOKEN = "fake-bot-token-for-tests.only.not-a-real-discord-token";
const SID = `AC${"0".repeat(32)}`;
const AUTH = "f".repeat(32);

beforeEach(async () => {
  paths = tempPaths();
  await initialize(paths, { actor: "test" });
  ctx = await openContext(paths, "dashboard");
  for (const [k, v] of Object.entries(NO_ENV)) process.env[k] = v;
});
afterEach(() => {
  for (const k of Object.keys(NO_ENV)) delete process.env[k];
  paths.cleanup();
});

describe("credentials", () => {
  test("pasted ones are sealed, never logged, and the environment wins", () => {
    expect(credentialSource(ctx, "discord_token", NO_ENV)).toBeNull();
    saveCredential(ctx, "discord_token", ` ${TOKEN} `);
    expect(credentialSource(ctx, "discord_token", NO_ENV)).toBe("dashboard");
    expect(readCredential(ctx, "discord_token", NO_ENV)).toBe(TOKEN);
    expect(readDiscordToken(ctx)).toBe(TOKEN);
    expect(JSON.stringify(recentEvents(ctx.db, 20))).not.toContain(TOKEN);
    expect(credentialSource(ctx, "discord_token", { ...NO_ENV, DISCORD_BOT_TOKEN: "from-env" })).toBe("environment");
    expect(readCredential(ctx, "discord_token", { ...NO_ENV, DISCORD_BOT_TOKEN: "from-env" })).toBe("from-env");
    // Without a context only the environment counts, as before.
    expect(readCredential(undefined, "discord_token", NO_ENV)).toBe("");
    forgetCredential(ctx, "discord_token");
    expect(credentialSource(ctx, "discord_token", NO_ENV)).toBeNull();
  });

  test("Twilio's SID and token, and checks on what's pasted", () => {
    saveCredential(ctx, "twilio", `${SID}:${AUTH}`);
    expect(readTwilioCredentials(ctx)).toEqual({ sid: SID, token: AUTH });
    expect(readCredential(ctx, "twilio", { ...NO_ENV, TWILIO_ACCOUNT_SID: "ACx", TWILIO_AUTH_TOKEN: "y" })).toBe(
      "ACx:y",
    );
    expect(() => saveCredential(ctx, "twilio", "nope")).toThrow("SID and the auth token");
    expect(() => saveCredential(ctx, "twilio", `AB${"0".repeat(32)}:${AUTH}`)).toThrow("AC followed");
    expect(() => saveCredential(ctx, "hibp_key", "short")).toThrow("32 letters");
    expect(() => saveCredential(ctx, "discord_token", "not a token")).toThrow("bot token");
  });

  test("only a person can set them", async () => {
    const agent = await openContext(paths, "claude-code");
    expect(() => saveCredential(agent, "hibp_key", "a".repeat(32))).toThrow("Only a person");
    expect(() => forgetCredential(agent, "hibp_key")).toThrow("Only a person");
  });

  test("a pasted HIBP key turns breach watch on", () => {
    const off = () => listUserSettings(ctx).find((s) => s.key === "frequency.breach_check_days");
    expect(off()).toHaveProperty("off");
    saveCredential(ctx, "hibp_key", "a".repeat(32));
    expect(off()).not.toHaveProperty("off");
  });
});

describe("setup progress", () => {
  test("follows people, inboxes and services, and never shows a secret", () => {
    let p = setupProgress(ctx);
    expect(p.people).toEqual({ done: false, count: 0 });
    expect(p.inbox.done).toBe(false);
    expect(p.discord.done).toBe(false);
    expect(p.finishedAt).toBeNull();

    const jane = addPerson(ctx, { displayName: "Jane", jurisdiction: "AZ", consent: true });
    setOptOutEmail(ctx, jane.id, "jane.optout@example.com");
    setMailbox(ctx, jane.id, {
      host: "imap.example.com",
      port: 993,
      user: "jane.optout@example.com",
      password: "app-password",
      secure: true,
    });
    saveCredential(ctx, "discord_token", TOKEN);
    setDiscordSetup(ctx, { channelId: "112233445566778899", allowedUserIds: ["998877665544332211"] });
    p = setupProgress(ctx);
    expect(p.people.done).toBe(true);
    expect(p.inbox).toEqual({ done: true, withOptOutEmail: 1, withMailbox: 1 });
    expect(p.discord).toMatchObject({ done: true, token: "dashboard", channelId: "112233445566778899" });
    const shown = JSON.stringify(p);
    for (const secret of [TOKEN, "app-password", "jane.optout@example.com"]) expect(shown).not.toContain(secret);
    expect(finishSetup(ctx).finishedAt).not.toBeNull();
  });

  test("a person's own setting, and going back to the household's", () => {
    const jane = addPerson(ctx, { displayName: "Jane", jurisdiction: "AZ", consent: true });
    const key = "frequency.full_sweep_days";
    const own = () => listUserSettings(ctx, jane.id).find((s) => s.key === key);
    expect(own()).toMatchObject({ overridden: false, value: 30 });
    setUserSetting(ctx, key, "7", jane.id);
    expect(own()).toMatchObject({ overridden: true, value: 7 });
    setUserSetting(ctx, key, "14");
    expect(clearPersonSetting(ctx, key, jane.id)).toMatchObject({ overridden: false, value: 14 });
    expect(resolveSetting(ctx, key, jane.id)).toBe(14);
    expect(() => clearPersonSetting(ctx, key, "")).toThrow("Name the person");
  });

  test("the agent's browser asks sites not to sell data unless someone turns that off", () => {
    expect(resolveSetting(ctx, "agent.privacy_signal")).toBe(true);
    setUserSetting(ctx, "agent.privacy_signal", "false");
    expect(resolveSetting(ctx, "agent.privacy_signal")).toBe(false);
  });
});

describe("leases", () => {
  test("one holder at a time, until it lapses", () => {
    const t0 = new Date("2026-01-01T00:00:00Z");
    expect(holdLease(ctx, "discord", "a", 60_000, t0)).toBe(true);
    expect(holdLease(ctx, "discord", "b", 60_000, new Date(t0.getTime() + 30_000))).toBe(false);
    expect(holdLease(ctx, "discord", "a", 60_000, new Date(t0.getTime() + 30_000))).toBe(true);
    expect(holdLease(ctx, "discord", "b", 60_000, new Date(t0.getTime() + 89_000))).toBe(false);
    expect(holdLease(ctx, "discord", "b", 60_000, new Date(t0.getTime() + 91_000))).toBe(true);
    expect(holdLease(ctx, "sms", "a", 60_000, t0)).toBe(true);
  });
});
