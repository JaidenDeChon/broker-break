import {
  agentEngine,
  type CamoufoxProgress,
  camoufoxExecutable,
  camoufoxRelease,
  findLive,
  installCamoufox,
  KEYS,
  type LiveBrowser,
  type LiveInput,
  listLive,
  openPersonBrowser,
  removeCamoufox,
  watchLive,
} from "@broker-break/browser";
import {
  ADDRESS_MODES,
  AGENT_PROVIDERS,
  type AgentProviderId,
  addIdentifier,
  addPerson,
  addressChoice,
  applyHostSettings,
  askCompany,
  audit,
  auditRunReveal,
  autopilotStatus,
  BROWSER_ENGINES,
  blankLetter,
  breachCheckRunning,
  breachStatus,
  browserProfileDir,
  CATALOG_CHOICES,
  COMPANY_KINDS,
  type Context,
  cancelMailSignIn,
  captchaModelStatus,
  caseCounts,
  catalogEntry,
  catalogList,
  catalogNewSite,
  checkBreaches,
  checkForUpdate,
  checkMail,
  checkMailSignIn,
  checkOptOutEmail,
  clearCaptchaModel,
  clearPersonSetting,
  companyListState,
  complaintFor,
  completeTask,
  coverageByState,
  coverageFor,
  createBackup,
  currentHostSettings,
  currentRun,
  dashboardStats,
  describeAgent,
  describeBrowserProfile,
  describeCaptchaModel,
  draftYaml,
  editPerson,
  evidenceFor,
  exposureTrend,
  finishMailSignIn,
  finishSetup,
  forgetBrowserProfile,
  forgetCredential,
  forgetReply,
  forgetSavedAgent,
  freezeStatus,
  getBrowserEngine,
  getCaptchaModel,
  getCase,
  getDiscordSetup,
  getInbox,
  getMailThread,
  getPerson,
  getRun,
  getSmsSetup,
  HELPER_OS,
  type HelperOs,
  hasPassphrase,
  helperCheckIn,
  helperPlan,
  helperProgress,
  helperSetupDownload,
  helperStatus,
  helperTokenHash,
  hostBrowserOn,
  householdOverview,
  installedVersion,
  LETTERS_PER_DAY,
  leftoverLinks,
  letterFor,
  listBreaches,
  listBrokers,
  listCases,
  listCompanies,
  listingDetail,
  listJurisdictions,
  listListings,
  listMailThreads,
  listMessages,
  listOnceSteps,
  listPeople,
  listRuns,
  listTasks,
  listUserSettings,
  liveBrowsersDir,
  MAX_CERTIFICATE_CHARS,
  MAX_ID_IMAGE_BYTES,
  MAX_REPLY,
  type MailFetcher,
  type MailSender,
  type MonthlySenders,
  mailboxes,
  mailProviders,
  mailSignIn,
  mailThreadKeys,
  markOnceStep,
  markThread,
  monthlyEmail,
  monthlyPreview,
  monthlyStatus,
  type OAuthDeps,
  ONCE_MARKS,
  PdError,
  parseCredentialName,
  parseIdentifierKind,
  passwordLeaks,
  personReport,
  profileInUse,
  pullCaptchaModel,
  RULE_MEANINGS,
  readEvidence,
  readIdDocument,
  recentActivity,
  removeCatalogEntry,
  removeIdDocument,
  removeIdentifier,
  removeMailbox,
  removePerson,
  replaceWithBackup,
  replyToThread,
  requestCatalogDraft,
  requestHelperJob,
  requirePerson,
  resendTaskMessage,
  resetCatalogEntry,
  resumeConnection,
  retryBlockedSoon,
  retryMonthlyMessage,
  runSteps,
  saveCatalogEntry,
  saveCredential,
  schema,
  setAccounts,
  setAddressChoice,
  setAgentConfig,
  setAutopilot,
  setBrowserEngine,
  setCaptchaModel,
  setCompanyChoice,
  setDiscordSetup,
  setFrozen,
  setHostBrowser,
  setIdDocumentBytes,
  setMailbox,
  setMailboxCertificate,
  setMonthlyChoice,
  setOptOutEmail,
  setSmsSetup,
  setUserSetting,
  setupProgress,
  setVaultPassphrase,
  shareableReport,
  showRecoveryCode,
  smsNumbers,
  startMailSignIn,
  status,
  stopRun,
  taskBrowserTarget,
  taskCaptchaPicture,
  taughtRules,
  teachReply,
  testAgent,
  testDiscord,
  testMonthlyMessage,
  tokenReport,
  type UpdateInfo,
  USAGE_RANGES,
  type UsageRange,
  unreadMail,
  useSavedAgent,
} from "@broker-break/core";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { Hono, type Context as HonoContext } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { changePassword, hasPassword, SESSION_COOKIE, SESSION_HOURS, Sessions, setFirstPassword } from "./auth";
import {
  dashboardHosts,
  errorReply,
  HelperProgressState,
  helperGuard,
  hostGuard,
  sameSiteRefusal,
  securityHeaders,
  serveWeb,
} from "./http";
import {
  hasPasskeyAt,
  listPasskeys,
  MAX_NAME,
  Passkeys,
  type RelyingParty,
  relyingParty,
  removePasskey,
} from "./passkeys";
import type { PhoneUploads } from "./phone";
import { type CheckState, lastCheck, lastTick } from "./scheduler";

/**
 * The dashboard's API, over the same core library as pd. It listens on
 * localhost only. Every route but login needs a session; every change needs
 * the X-Broker-Break header (a cross-site page can't send it), and requests
 * whose Host isn't a local name are refused, which stops DNS rebinding.
 */

export interface AppOptions {
  /** Hostnames the dashboard answers to, besides localhost and 127.0.0.1. */
  allowedHosts?: string[];
  /** The built dashboard, served at /. */
  webDir?: string;
  /** Runs the scheduler once, now. */
  runNow?: () => Promise<{ started: boolean; reason?: string }>;
  /** Whether a tick is going and how the last one ended, for "Check now". */
  checkState?: () => CheckState;
  /** Mark cookies Secure (when served over https by a proxy). */
  secureCookies?: boolean;
  /** One-time links for adding a redacted ID from a phone. Off when not given. */
  phone?: PhoneUploads;
  /** The SHA-256 of the helper's token; read from its Compose secret when not given. */
  helperTokenHash?: string;
  /**
   * After a restore closed the database: stop, so the app starts again on the
   * restored data (Docker restarts it). Without it the restore is refused.
   */
  restartAfterRestore?: () => void;
  /** Asks GitHub for the newest version; tests pass a stand-in. */
  checkForUpdate?: () => Promise<UpdateInfo>;
  /** How the Email page reads and sends mail; tests and previews pass stand-ins. IMAP and SMTP when not given. */
  mail?: { fetch?: MailFetcher; send?: MailSender; oauth?: OAuthDeps };
  /** How the monthly message is sent when a person presses Send a test or Try again; tests and previews pass stand-ins. */
  monthly?: MonthlySenders;
  /** Asks Have I Been Pwned about a password's fingerprint; tests pass a stand-in. */
  passwordFetch?: typeof fetch;
  /** For an agent the person runs themselves: its MCP settings and instructions (pd agent mcp-config). */
  externalAgent?: {
    config: (composeFile?: string) => ExternalAgentConfig;
    instructions: () => string;
  };
}

export interface ExternalAgentConfig {
  mcpServers: Record<string, { command: string; args: string[] }>;
  allowTools: Record<string, readonly string[]>;
  codex: string[];
  prompt: string;
}

/** API paths open without a session. */
const OPEN_PATHS = new Set([
  "/api/session",
  "/api/login",
  "/api/setup",
  "/api/password/reset",
  "/api/passkey/options",
  "/api/passkey/login",
]);

const PasswordBody = z.object({ password: z.string() });
const RunNowBody = z.object({ resumeConnection: z.boolean().optional() });
const ResetPasswordBody = z.object({ recoveryCode: z.string().max(200), password: z.string().max(1024) });
const ChangePasswordBody = z.object({
  current: z.string().max(1024),
  password: z.string().max(1024),
  removePasskeys: z.boolean().optional(),
});
/** A WebAuthn response as the browser sends it; @simplewebauthn checks the rest. */
const Credential = z.looseObject({
  id: z.string().max(1024),
  rawId: z.string().max(1024),
  type: z.literal("public-key"),
  response: z.looseObject({
    clientDataJSON: z.string().max(16_384),
    attestationObject: z.string().max(65_536).optional(),
    authenticatorData: z.string().max(16_384).optional(),
    signature: z.string().max(1024).optional(),
  }),
});
const PasskeyLoginBody = z.object({ response: Credential });
const NewPasskeyBody = z.object({ name: z.string().max(MAX_NAME), response: Credential });
const IdentifierBody = z.object({ kind: z.string(), value: z.string(), current: z.boolean().optional() });
const NewPersonBody = z.object({
  displayName: z.string(),
  jurisdiction: z.string(),
  consent: z.boolean(),
  identifiers: z.array(IdentifierBody).optional(),
  optOutEmail: z.string().optional(),
});
const EditPersonBody = z.object({
  displayName: z.string().optional(),
  jurisdiction: z.string().optional(),
  consent: z.boolean().optional(),
  active: z.boolean().optional(),
  optOutEmail: z.string().optional(),
});
const FreezeBody = z.object({ frozen: z.boolean() });
const DoneBody = z.object({ decision: z.string().optional(), urls: z.array(z.string().max(2048)).max(50).optional() });
const AgentBody = z.object({
  provider: z.enum(AGENT_PROVIDERS.map((p) => p.id) as [AgentProviderId, ...AgentProviderId[]]),
  model: z.string().max(200).optional(),
  baseUrl: z.string().max(500).optional(),
  apiKey: z.string().max(4096).optional(),
  clearKey: z.boolean().optional(),
});
const CredentialBody = z.object({ value: z.string().max(4096) });
const DiscordBody = z.object({ channelId: z.string().max(30), allowedUserIds: z.array(z.string().max(30)).max(20) });
const { MESSAGE_CHANNELS } = schema;
const MonthlyBody = z.object({
  channel: z.enum(MESSAGE_CHANNELS).nullable(),
  email: z.string().max(320).optional(),
  timeZone: z.string().max(100),
});
const SmsBody = z.object({ from: z.string().max(20), to: z.array(z.string().max(20)).max(10) });
const MailboxBody = z.object({
  host: z.string().max(253),
  port: z.number().int(),
  user: z.string().max(320),
  password: z.string().max(1024).optional(),
  secure: z.boolean(),
  send: z
    .object({ host: z.string().max(253), port: z.number().int(), secure: z.boolean() })
    .nullable()
    .optional(),
});
const PhoneLinkBody = z.object({ host: z.string().max(253).optional() });
const CaptchaModelBody = z.object({ model: z.string().max(160), baseUrl: z.string().max(300) });
/** A catalog entry, as the form's object or as YAML. The schema itself is checked in core. */
const EntryBody = z.object({
  entry: z.record(z.string(), z.unknown()).optional(),
  yaml: z.string().max(65_536).optional(),
});
const DraftAskBody = z.object({ domain: z.string().max(253) });
const LiveInputBody: z.ZodType<LiveInput> = z.discriminatedUnion("type", [
  z.object({ type: z.literal("click"), x: z.number().min(0).max(1), y: z.number().min(0).max(1) }),
  z.object({
    type: z.literal("wheel"),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    deltaY: z.number().min(-5000).max(5000),
  }),
  z.object({ type: z.literal("text"), text: z.string().min(1).max(500) }),
  z.object({ type: z.literal("key"), key: z.enum(KEYS) }),
]);
const LiveOpenBody = z.object({ task: z.string().max(64) });
const BrowserEngineBody = z.object({ engine: z.enum(BROWSER_ENGINES) });
const HostBrowserBody = z.object({ onHost: z.boolean() });
const HelperJobBody = z.object({ action: z.enum(["update", "restart", "logs"]) });
const HostSettingsBody = z
  .object({
    captchaModel: z.boolean(),
    phone: z.boolean(),
    dashboardPort: z.number().int(),
    phonePort: z.number().int(),
  })
  .partial();
const HelperCheckInBody = z.object({
  os: z.enum(HELPER_OS),
  version: z.string().max(20),
  // Shown in settings the person copies; no control characters.
  dir: z
    .string()
    .max(1024)
    .refine((d) => d.length > 0 && [...d].every((ch) => ch.charCodeAt(0) >= 32))
    .optional(),
});
const VaultBody = z.object({ passphrase: z.string().max(1024).nullable(), password: z.string().max(1024) });
const ReplyBody = z.object({ text: z.string().max(MAX_REPLY) });
const MailCheckBody = z.object({ person: z.string().max(64).optional() });
const MailSignInBody = z.object({ provider: z.enum(["microsoft", "google"]), send: z.boolean().optional() });
const MailSignInAddressBody = z.object({ address: z.string().max(4096) });
const CertificateBody = z.object({ certificate: z.string().max(MAX_CERTIFICATE_CHARS) });
const AddressChoiceBody = z.object({
  mode: z.enum(ADDRESS_MODES),
  domain: z.string().max(253).optional(),
  apiKey: z.string().max(200).optional(),
});
const SettingBody = z.object({ value: z.union([z.string(), z.number(), z.boolean()]), person: z.string().optional() });

const MAX_ACCOUNTS = 200;
const AccountIds = z.array(z.string().max(64)).max(MAX_ACCOUNTS);
const AccountsBody = z.object({ carriers: AccountIds.optional(), platforms: AccountIds.optional() });
const OnceMarkBody = z.object({ mark: z.enum(ONCE_MARKS).nullable() });
const AutopilotBody = z.object({ on: z.boolean() });
const MAX_SKIPPED_COMPANIES = 2000;
const CompanyChoiceBody = z.object({
  skipKinds: z.array(z.enum(COMPANY_KINDS)).max(COMPANY_KINDS.length).optional(),
  registeredOnly: z.boolean().optional(),
  skip: z.array(z.string().max(80)).max(MAX_SKIPPED_COMPANIES).optional(),
});
const AskCompanyBody = z.object({ ask: z.boolean() });
const ReplyRuleBody = z.object({ meaning: z.string().max(40), phrase: z.string().max(400) });
const PhraseBody = z.object({ phrase: z.string().max(400) });
const PasswordCheckBody = z.object({ password: z.string().min(1).max(1024) });
/** Password checks each ask an outside service, so there are only so many a minute. */
const MAX_PASSWORD_CHECKS = 20;
const PASSWORD_CHECK_WINDOW_MS = 60_000;

/** Reads a JSON body, or answers 400 when it's missing or the wrong shape. */
async function body<T>(c: HonoContext, schema: z.ZodType<T>, optional = false): Promise<T> {
  const raw = await c.req.json().catch(() => (optional ? {} : undefined));
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new PdError("bad_request", "The request body isn't valid.");
  return parsed.data;
}

/**
 * The port the dashboard has on the computer it runs on: this request's, when
 * it came to a local name, else the one the install uses. Google's sign-in
 * comes back to it on 127.0.0.1.
 */
const dashboardPort = (c: HonoContext) =>
  Number(/^(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)$/i.exec(c.req.header("host") ?? "")?.[1]) ||
  currentHostSettings().dashboardPort;

export function createApp(ctx: Context, opts: AppOptions = {}) {
  const sessions = new Sessions(ctx);
  const passkeys = new Passkeys(ctx);
  const hosts = dashboardHosts(opts.allowedHosts);
  const app = new Hono();

  app.onError(errorReply);

  app.use("*", hostGuard(hosts));
  app.use("*", securityHeaders);

  const api = new Hono();
  api.use("*", async (c, next) => {
    const refused = sameSiteRefusal(c, hosts);
    if (refused) return refused;
    if (!OPEN_PATHS.has(c.req.path) && !sessions.valid(getCookie(c, SESSION_COOKIE))) {
      return c.json({ error: { code: "unauthorized", message: "Sign in first." } }, 401);
    }
    await next();
    c.header("Cache-Control", "no-store");
  });

  const startSession = (c: HonoContext, token: string) =>
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "Strict",
      secure: Boolean(opts.secureCookies),
      path: "/",
      maxAge: SESSION_HOURS * 3600,
    });
  const rp = (c: HonoContext): RelyingParty => relyingParty(c.req.header("origin"));

  /* Session ---------------------------------------------------------------- */

  api.get("/session", (c) =>
    c.json({
      signedIn: sessions.valid(getCookie(c, SESSION_COOKIE)),
      needsPassword: !hasPassword(ctx),
      hasPasskeys: hasPasskeyAt(ctx, (c.req.header("host") ?? "").replace(/:\d+$/, "").toLowerCase()),
    }),
  );
  // First run only: set the password from the dashboard. Afterward it's changed under Settings (or with pd).
  api.post("/setup", async (c) => {
    const { password } = await body(c, PasswordBody);
    await setFirstPassword(ctx, password);
    startSession(c, await sessions.login(password));
    return c.json({ signedIn: true });
  });
  api.post("/login", async (c) => {
    const { password } = await body(c, PasswordBody);
    startSession(c, await sessions.login(password));
    return c.json({ signedIn: true });
  });
  // Forgotten: the recovery code sets a new one. Every other browser and every passkey is signed out.
  api.post("/password/reset", async (c) => {
    const { recoveryCode, password } = await body(c, ResetPasswordBody);
    startSession(c, sessions.loginAfterChange(await sessions.resetPassword(recoveryCode, password)));
    return c.json({ signedIn: true });
  });
  // Changing it needs the current one; this browser stays signed in, others are signed out.
  api.post("/password", async (c) => {
    const { current, password, removePasskeys } = await body(c, ChangePasswordBody);
    startSession(c, sessions.loginAfterChange(await changePassword(ctx, sessions, current, password, removePasskeys)));
    return c.json({ changed: true });
  });
  api.post("/passkey/options", async (c) => c.json(await passkeys.signInOptions(rp(c))));
  api.post("/passkey/login", async (c) => {
    const { response } = await body(c, PasskeyLoginBody);
    const id = await passkeys.verifySignIn(rp(c), response as unknown as AuthenticationResponseJSON);
    startSession(c, sessions.loginWithPasskey(id));
    return c.json({ signedIn: true });
  });
  api.post("/logout", (c) => {
    sessions.logout(getCookie(c, SESSION_COOKIE));
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ signedIn: false });
  });

  /* Passkeys -------------------------------------------------------------- */

  api.get("/passkeys", (c) => c.json(listPasskeys(ctx)));
  // Adding a passkey asks for the password again, so a borrowed session can't add one.
  api.post("/passkeys/options", async (c) => {
    const { password } = await body(c, PasswordBody);
    await sessions.checkPassword(password);
    return c.json(await passkeys.registrationOptions(getCookie(c, SESSION_COOKIE)!, rp(c)));
  });
  api.post("/passkeys", async (c) => {
    const { name, response } = await body(c, NewPasskeyBody);
    const reg = response as unknown as RegistrationResponseJSON;
    const token = getCookie(c, SESSION_COOKIE)!;
    return c.json(await passkeys.register(token, rp(c), name, reg, Date.now(), () => sessions.valid(token)));
  });
  api.delete("/passkeys/:id", (c) => {
    removePasskey(ctx, c.req.param("id"));
    return c.json({ removed: true });
  });

  /* Overview -------------------------------------------------------------- */

  api.get("/status", (c) =>
    c.json({
      ...status(ctx),
      schedulerLastTick: lastTick(ctx),
      breachWatch: breachStatus(ctx),
      agent: describeAgent(ctx).current,
      currentRun: currentRun(ctx),
    }),
  );
  api.get("/breaches", (c) => c.json(listBreaches(ctx, c.req.query("person"))));
  // Settings > Breach watch > Check now. It takes a few seconds per address, so it runs on and the
  // card follows it through /status; the breaches it finds appear under Found so far and as tasks.
  api.post("/breaches/check", (c) => {
    requirePerson(ctx.actor, "check for breaches now");
    if (!breachStatus(ctx).configured) {
      throw new PdError(
        "hibp_not_configured",
        "Breach watch needs a Have I Been Pwned API key: paste one under Settings > Breach watch.",
      );
    }
    if (breachCheckRunning())
      throw new PdError("busy", "A check is already going. It takes a few seconds per address.");
    void checkBreaches(ctx, new Date(), { force: true }).catch(() => undefined);
    return c.json({ started: true });
  });
  api.get("/overview", (c) => c.json(householdOverview(ctx)));
  api.get("/stats", (c) => c.json(dashboardStats(ctx)));
  api.get("/trend", (c) => c.json(exposureTrend(ctx, Math.min(365, Number(c.req.query("days") ?? 90) || 90))));
  api.get("/jurisdictions", (c) => c.json(listJurisdictions()));
  api.get("/brokers", (c) => c.json(listBrokers(ctx)));
  /* The broker catalog: shipped entries, a person's edits, and sites of their own. */
  api.get("/catalog", (c) => c.json({ sites: catalogList(ctx), choices: CATALOG_CHOICES }));
  api.get("/catalog/new", (c) => c.json(catalogNewSite(ctx, c.req.query("domain") ?? "")));
  api.post("/catalog", async (c) => c.json(saveCatalogEntry(ctx, undefined, await body(c, EntryBody))));
  api.post("/catalog/drafts", async (c) =>
    c.json(requestCatalogDraft(ctx, { domain: (await body(c, DraftAskBody)).domain })),
  );
  api.get("/catalog/:slug", (c) => c.json(catalogEntry(ctx, c.req.param("slug"))));
  api.get("/catalog/:slug/yaml", (c) => c.json({ yaml: draftYaml(ctx, c.req.param("slug")) }));
  api.put("/catalog/:slug", async (c) => c.json(saveCatalogEntry(ctx, c.req.param("slug"), await body(c, EntryBody))));
  api.post("/catalog/:slug/draft", (c) => c.json(requestCatalogDraft(ctx, { slug: c.req.param("slug") })));
  api.post("/catalog/:slug/reset", (c) => c.json(resetCatalogEntry(ctx, c.req.param("slug"))));
  api.delete("/catalog/:slug", (c) => c.json(removeCatalogEntry(ctx, c.req.param("slug"))));
  api.get("/activity", (c) =>
    c.json(recentActivity(ctx, { limit: Number(c.req.query("limit") ?? 200), actor: c.req.query("actor") })),
  );
  api.get("/usage", (c) => {
    const range = c.req.query("range") ?? "week";
    if (!(USAGE_RANGES as readonly string[]).includes(range)) {
      throw new PdError("invalid_args", `Ranges: ${USAGE_RANGES.join(", ")}.`);
    }
    // The viewer's time zone, like "America/Phoenix", so "today" and each day are theirs.
    return c.json(tokenReport(ctx, range as UsageRange, c.req.query("tz") || "UTC"));
  });
  /* Agent runs: a list like CI pipelines, each run's jobs, and its live log. */
  api.get("/runs", (c) => c.json(listRuns(ctx, { limit: Number(c.req.query("limit") ?? 50) || 50 })));
  api.get("/runs/current", (c) => c.json(currentRun(ctx)));
  api.get("/runs/:id", (c) => c.json(getRun(ctx, c.req.param("id"))));
  api.get("/runs/:id/steps", (c) => {
    const id = c.req.param("id");
    const reveal = c.req.query("reveal") === "1";
    const steps = runSteps(ctx, id, { after: Number(c.req.query("after") ?? 0) || 0, reveal });
    if (reveal) auditRunReveal(ctx, id);
    return c.json(steps);
  });
  api.post("/runs/:id/stop", (c) => c.json(stopRun(ctx, c.req.param("id"))));
  api.post("/scheduler/run", async (c) => {
    if (!opts.runNow) throw new PdError("no_scheduler", "The scheduler isn't running in this process.");
    // "Run anyway": a person lifts the pause that sites blocking this connection put on agents.
    const { resumeConnection: resume } = await body(c, RunNowBody, true);
    if (resume) {
      requirePerson(ctx.actor, "run agents while sites are blocking this connection");
      resumeConnection(ctx);
    }
    return c.json(await opts.runNow());
  });
  // "Check now" follows its tick here until it ends, then shows what it came to.
  api.get("/scheduler/check", (c) =>
    c.json(opts.checkState?.() ?? ({ runningSince: null, last: lastCheck(ctx) } satisfies CheckState)),
  );
  api.post(
    "/backup/restore",
    bodyLimit({
      maxSize: 2 * 1024 ** 3,
      onError: () => {
        throw new PdError("backup_too_large", "That file is over 2 GB, so it isn't a backup from this app.");
      },
    }),
    async (c) => {
      const restart = opts.restartAfterRestore;
      if (!restart) throw new PdError("no_restart", "This dashboard can't restart itself, so restore with pd restore.");
      const archive = new Uint8Array(await c.req.arrayBuffer());
      try {
        return c.json(replaceWithBackup(ctx, archive));
      } finally {
        // Once the database is closed, restored or not, only a restart opens it again.
        if (!ctx.db.$client.open) restart();
      }
    },
  );
  // Shown again only after the password is typed again: it opens everything.
  api.post("/recovery-code", async (c) => {
    const { password } = await body(c, PasswordBody);
    await sessions.checkPassword(password);
    return c.json(showRecoveryCode(ctx));
  });
  api.get("/backup", (c) => {
    const data = createBackup(ctx);
    const name = `broker-break-${new Date().toISOString().slice(0, 10)}.bbbackup`;
    return c.body(new Uint8Array(data), 200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${name}"`,
    });
  });

  /* People --------------------------------------------------------------- */

  api.get("/people", (c) => c.json(listPeople(ctx)));
  api.post("/people", async (c) => {
    const b = await body(c, NewPersonBody);
    // Checked first, so a mistyped address doesn't leave the person added without it.
    if (b.optOutEmail) checkOptOutEmail(b.optOutEmail);
    const p = addPerson(ctx, {
      displayName: b.displayName,
      jurisdiction: b.jurisdiction,
      consent: b.consent,
      identifiers: (b.identifiers ?? []).map((i) => ({ ...i, kind: parseIdentifierKind(i.kind) })),
    });
    if (b.optOutEmail) setOptOutEmail(ctx, p.id, b.optOutEmail);
    return c.json(getPerson(ctx, p.id, { reveal: false }), 201);
  });
  api.get("/people/:id", (c) => c.json(getPerson(ctx, c.req.param("id"), { reveal: c.req.query("reveal") === "1" })));
  api.patch("/people/:id", async (c) => {
    const b = await body(c, EditPersonBody);
    const id = c.req.param("id");
    if (b.optOutEmail) checkOptOutEmail(b.optOutEmail);
    const out = editPerson(ctx, id, b);
    if (b.optOutEmail) setOptOutEmail(ctx, id, b.optOutEmail);
    return c.json(b.optOutEmail ? { ...out, hasOptOutEmail: true } : out);
  });
  api.delete("/people/:id", (c) => c.json(removePerson(ctx, c.req.param("id"))));
  api.post("/people/:id/identifiers", async (c) => {
    const b = await body(c, IdentifierBody);
    return c.json(addIdentifier(ctx, c.req.param("id"), { ...b, kind: parseIdentifierKind(b.kind) }), 201);
  });
  // The opt-out inbox: read for confirmation emails only. The password is sealed and never sent back.
  api.put("/people/:id/mailbox", async (c) => c.json(setMailbox(ctx, c.req.param("id"), await body(c, MailboxBody))));
  api.delete("/people/:id/mailbox", (c) => c.json(removeMailbox(ctx, c.req.param("id"))));
  // For the inbox form: the opt-out address and the inbox's server and user, logged. Never its password.
  api.get("/people/:id/inbox", (c) => c.json(getInbox(ctx, c.req.param("id"))));
  api.delete("/people/:id/identifiers/:identifierId", (c) =>
    c.json(removeIdentifier(ctx, c.req.param("id"), c.req.param("identifierId"))),
  );

  /* Redacted ID ---------------------------------------------------------- */

  const phone = () => {
    if (!opts.phone) throw new PdError("phone_off", "Adding an ID from a phone isn't available in this setup.");
    return opts.phone;
  };
  const sandboxed = (c: HonoContext, f: { bytes: Uint8Array; type: string }) =>
    c.body(new Uint8Array(f.bytes), 200, { "Content-Type": f.type, "Content-Security-Policy": "sandbox" });
  // Looking decrypts it, and each look is logged. Sandboxed like evidence.
  api.get("/people/:id/id-document", (c) => sandboxed(c, readIdDocument(ctx, c.req.param("id"))));
  api.put(
    "/people/:id/id-document",
    bodyLimit({
      maxSize: MAX_ID_IMAGE_BYTES,
      onError: () => {
        throw new PdError("id_too_large", "The ID should be under 10 MB.");
      },
    }),
    async (c) => {
      const id = c.req.param("id");
      const out = setIdDocumentBytes(ctx, id, new Uint8Array(await c.req.arrayBuffer()));
      // A photo from the phone that was waiting to be covered here isn't needed anymore.
      opts.phone?.savedFor(id);
      return c.json(out);
    },
  );
  api.delete("/people/:id/id-document", (c) => c.json(removeIdDocument(ctx, c.req.param("id"))));
  api.get("/phone-upload", (c) =>
    c.json(opts.phone ? { available: true, ...opts.phone.info() } : { available: false }),
  );
  api.post("/people/:id/id-document/phone-link", async (c) => {
    const { host } = await body(c, PhoneLinkBody, true);
    return c.json(phone().open(c.req.param("id"), host), 201);
  });
  api.get("/phone-upload/:linkId", (c) => c.json(phone().status(c.req.param("linkId"))));
  // The photo a phone sent to be covered here, as taken. Sandboxed, and dropped when the link closes.
  api.get("/phone-upload/:linkId/photo", (c) => sandboxed(c, phone().photo(c.req.param("linkId"))));
  api.delete("/phone-upload/:linkId", (c) => {
    phone().discard(c.req.param("linkId"));
    return c.json({ closed: true });
  });

  /* Listings, evidence, tasks, messages ----------------------------------- */

  api.get("/listings", (c) => c.json(listListings(ctx, { personId: c.req.query("person") })));
  api.get("/listings/:id", (c) => c.json(listingDetail(ctx, c.req.param("id"))));
  api.get("/evidence/:owner", (c) => {
    const e = evidenceFor(ctx, c.req.param("owner"));
    const bytes = readEvidence(ctx, e.path, e.ownerId);
    const ext =
      e.path
        .replace(/\.sealed$/, "")
        .split(".")
        .pop() ?? "";
    const type =
      { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", html: "text/plain" }[ext] ??
      "application/octet-stream";
    return c.body(new Uint8Array(bytes), 200, { "Content-Type": type, "Content-Security-Policy": "sandbox" });
  });
  api.get("/tasks", (c) =>
    c.json(
      listTasks(ctx, {
        all: c.req.query("all") === "1",
        personId: c.req.query("person"),
        // Only screens that show the cards ask for the links: they hold names, so each fetch is logged.
        guide: c.req.query("links") === "1",
      }),
    ),
  );
  api.post("/tasks/:id/done", async (c) => {
    const { decision, urls } = await body(c, DoneBody, true);
    return c.json(completeTask(ctx, c.req.param("id"), { decision, urls }));
  });
  api.get("/messages", (c) =>
    c.json({ discord: Boolean(getDiscordSetup(ctx)), sms: Boolean(getSmsSetup(ctx)), messages: listMessages(ctx) }),
  );

  /* Email ------------------------------------------------------------------ */

  // Each inbox's state and the threads. Subjects and first lines come blanked; "Show details" (reveal=1) is logged.
  api.get("/mail", (c) => {
    const reveal = c.req.query("reveal") === "1";
    const personId = c.req.query("person") || undefined;
    const threads = listMailThreads(ctx, { personId, reveal });
    if (reveal) audit(ctx.db, ctx.actor, "mail.reveal", "person", personId ?? null, { threads: threads.length });
    return c.json({ mailboxes: mailboxes(ctx), threads });
  });
  // For links from cards and the menu's count: which person and site pairs have email. Nothing readable.
  api.get("/mail/summary", (c) => c.json({ threads: mailThreadKeys(ctx), unread: unreadMail(ctx) }));
  api.get("/mail/threads/:person/:broker", (c) => {
    const reveal = c.req.query("reveal") === "1";
    const t = getMailThread(ctx, c.req.param("person"), c.req.param("broker"), { reveal });
    if (reveal) audit(ctx.db, ctx.actor, "mail.reveal", "person", t.personId, { broker: t.broker });
    return c.json(t);
  });
  // Opening a thread marks it read; "Mark unread" undoes that.
  api.post("/mail/threads/:person/:broker/read", (c) =>
    c.json(markThread(ctx, c.req.param("person"), c.req.param("broker"), true)),
  );
  api.post("/mail/threads/:person/:broker/unread", (c) =>
    c.json(markThread(ctx, c.req.param("person"), c.req.param("broker"), false)),
  );
  api.post("/mail/threads/:person/:broker/reply", async (c) => {
    const { text } = await body(c, ReplyBody);
    return c.json(
      await replyToThread(ctx, c.req.param("person"), c.req.param("broker"), text, new Date(), {
        send: opts.mail?.send,
      }),
    );
  });
  // "Check now": reads the inbox (one person's, or all) without waiting for the scheduler.
  api.post("/mail/check", async (c) => {
    const { person } = await body(c, MailCheckBody, true);
    return c.json(await checkMail(ctx, new Date(), opts.mail?.fetch, { personId: person }));
  });
  // The CAPTCHA the agent couldn't pass. No personal data, but sandboxed like evidence.
  api.get("/tasks/:id/captcha-picture", (c) => sandboxed(c, taskCaptchaPicture(ctx, c.req.param("id"))));
  api.post("/tasks/:id/resend", (c) => c.json(resendTaskMessage(ctx, c.req.param("id"))));

  /* Credit freezes and the printable report ------------------------------ */

  api.get("/people/:id/freeze", (c) => c.json(freezeStatus(ctx, c.req.param("id"))));
  api.put("/people/:id/freeze/:bureau", async (c) => {
    const { frozen } = await body(c, FreezeBody);
    return c.json(setFrozen(ctx, c.req.param("id"), c.req.param("bureau"), frozen));
  });
  api.get("/people/:id/report", (c) => c.json(personReport(ctx, c.req.param("id"))));

  /* Settings ------------------------------------------------------------- */

  api.get("/settings", (c) => c.json(listUserSettings(ctx, c.req.query("person") ?? "")));
  api.put("/settings/:key", async (c) => {
    const { value, person } = await body(c, SettingBody);
    return c.json(setUserSetting(ctx, c.req.param("key"), String(value), person ?? ""));
  });
  // A person's own value goes, so they follow the household's again.
  api.delete("/settings/:key", (c) => c.json(clearPersonSetting(ctx, c.req.param("key"), c.req.query("person") ?? "")));

  /* First-time setup and the optional services -------------------------- */

  api.get("/setup/progress", (c) => c.json(setupProgress(ctx)));
  api.post("/setup/finish", (c) => c.json(finishSetup(ctx)));
  // Pasted once and sealed; no route sends a credential back, only where it came from.
  api.put("/credentials/:name", async (c) =>
    c.json(saveCredential(ctx, parseCredentialName(c.req.param("name")), (await body(c, CredentialBody)).value)),
  );
  api.delete("/credentials/:name", (c) => c.json(forgetCredential(ctx, parseCredentialName(c.req.param("name")))));
  api.put("/discord", async (c) => c.json(setDiscordSetup(ctx, await body(c, DiscordBody))));
  api.post("/discord/test", async (c) => c.json(await testDiscord(ctx)));
  api.put("/sms", async (c) => c.json(setSmsSetup(ctx, await body(c, SmsBody))));
  // The household's numbers, for the form to show. Logged, since they're personal.
  api.get("/sms/numbers", (c) => c.json(smsNumbers(ctx)));

  /* The agent's AI ---------------------------------------------------- */

  /* The agent's browser: which one, and its saved profile ------------------ */

  api.get("/browser-profile", (c) => c.json(describeBrowserProfile(ctx)));

  // Camoufox's download: one at a time, and it takes minutes, so the screen asks how it's going.
  let camoufoxJob: { state: "working" | "failed"; progress?: CamoufoxProgress; message?: string } | null = null;
  const camoufoxReady = () => camoufoxExecutable(ctx.paths.dataDir) !== null;
  const agentBrowserEngine = () => agentEngine(ctx.paths.dataDir);
  api.get("/browser", (c) => {
    const release = camoufoxRelease();
    const helper = helperStatus(ctx);
    return c.json({
      engine: getBrowserEngine(ctx),
      using: agentBrowserEngine(),
      host: { on: hostBrowserOn(ctx), helper: helper.hostBrowser, os: helper.os, connected: helper.connected },
      camoufox: {
        available: release !== null,
        version: release ? `${release.pin.version}-${release.pin.build}` : null,
        installed: camoufoxReady(),
        job: camoufoxJob,
      },
    });
  });
  api.put("/browser", async (c) => {
    const { engine } = await body(c, BrowserEngineBody);
    return c.json(setBrowserEngine(ctx, engine, engine === "chromium" || camoufoxReady()));
  });
  api.put("/browser/host", async (c) => {
    const { onHost } = await body(c, HostBrowserBody);
    return c.json(setHostBrowser(ctx, onHost));
  });
  api.post("/browser/camoufox", (c) => {
    requirePerson(ctx.actor, "download Camoufox");
    if (camoufoxJob?.state === "working") return c.json({ job: camoufoxJob }, 202);
    const job: NonNullable<typeof camoufoxJob> = { state: "working" };
    camoufoxJob = job;
    audit(ctx.db, ctx.actor, "browser.camoufox.download", "setting", null);
    installCamoufox(ctx.paths.dataDir, (p) => {
      job.progress = p;
    }).then(
      () => {
        if (camoufoxJob === job) camoufoxJob = null;
      },
      (e: Error) => {
        if (!(e instanceof PdError)) console.error(e);
        const message =
          e instanceof PdError
            ? e.message
            : (e as NodeJS.ErrnoException).code === "ENOSPC"
              ? "There isn't enough free space. Camoufox needs about 2 GB while it installs."
              : "Camoufox couldn't be installed. Try again.";
        if (camoufoxJob === job) camoufoxJob = { state: "failed", message };
      },
    );
    return c.json({ job }, 202);
  });
  api.delete("/browser/camoufox", (c) => {
    requirePerson(ctx.actor, "remove Camoufox");
    if (camoufoxJob?.state === "working") throw new PdError("busy", "Wait for the download to finish.");
    // A run that found the profile taken runs on a throwaway one, so ask the open browsers too.
    if (
      profileInUse(browserProfileDir(ctx.paths.dataDir, "camoufox")) ||
      listLive(liveDir).some((b) => b.engine === "camoufox")
    ) {
      throw new PdError("browser_busy", "Camoufox is open now. Try again when the run finishes.");
    }
    if (getBrowserEngine(ctx) === "camoufox") setBrowserEngine(ctx, "chromium", true);
    removeCamoufox(ctx.paths.dataDir);
    camoufoxJob = null;
    audit(ctx.db, ctx.actor, "browser.camoufox.remove", "setting", null);
    return c.json({ removed: true });
  });

  /* The agent's browser, live -------------------------------------------- */

  const liveDir = liveBrowsersDir(ctx.paths.dataDir);
  // The browser a person opened from a card; closed after a while without anyone watching.
  let personBrowser: { id: string; taskId: string; close: () => Promise<void>; idle?: Timer } | null = null;
  const PERSON_IDLE_MS = 10 * 60_000;
  const closePerson = async () => {
    const b = personBrowser;
    personBrowser = null;
    if (b?.idle) clearTimeout(b.idle);
    await b?.close();
    // The person may have passed the site's check: the agent tries the site on its next run.
    return b ? retryBlockedSoon(ctx, b.taskId) : false;
  };
  const touchPerson = () => {
    if (!personBrowser) return;
    if (personBrowser.idle) clearTimeout(personBrowser.idle);
    personBrowser.idle = setTimeout(() => void closePerson(), PERSON_IDLE_MS);
  };
  // One connection per browser, shared by everyone watching it. The promise
  // goes in first, so viewers arriving together share one connection.
  type Watcher = { live: Awaited<ReturnType<typeof watchLive>>; send: Set<(e: string, d: string) => void> };
  const watchers = new Map<string, Promise<Watcher | null>>();
  const watcher = (b: LiveBrowser) => {
    let w = watchers.get(b.id);
    if (w) return w;
    const send = new Set<(e: string, d: string) => void>();
    const tell = (e: string, d: string) => {
      for (const s of send) s(e, d);
    };
    w = watchLive(
      b,
      (f) => tell("frame", JSON.stringify(f)),
      (p) => tell("page", JSON.stringify({ url: p.url })),
      () => {
        if (watchers.get(b.id) === w) watchers.delete(b.id);
        tell("closed", "{}");
      },
    ).then(
      (live) => ({ live, send }),
      () => {
        watchers.delete(b.id);
        return null;
      },
    );
    watchers.set(b.id, w);
    return w;
  };
  const liveOr404 = (id: string) => {
    const b = findLive(liveDir, id);
    if (!b) throw new PdError("not_found", "That browser isn't open any more.");
    return b;
  };

  api.get("/live", (c) => {
    requirePerson(ctx.actor, "see the agent's browser");
    return c.json(listLive(liveDir).map(({ owner: _o, port: _p, token: _t, ...b }) => b));
  });
  api.post("/live/open", async (c) => {
    const { task: taskId } = await body(c, LiveOpenBody);
    const target = taskBrowserTarget(ctx, taskId);
    await closePerson();
    const opened = await openPersonBrowser({
      dataDir: ctx.paths.dataDir,
      engine: agentBrowserEngine(),
      url: target.url,
      site: target.site,
      task: taskId,
    });
    personBrowser = { ...opened, taskId };
    touchPerson();
    return c.json({ id: personBrowser.id });
  });
  api.post("/live/:id/close", async (c) => {
    requirePerson(ctx.actor, "close the agent's browser");
    const id = c.req.param("id");
    if (personBrowser?.id !== id) throw new PdError("not_found", "Only a browser you opened can be closed here.");
    const retrying = await closePerson();
    // Start that next run now, when the agent is set up to run on its own.
    const run = retrying && opts.runNow ? await opts.runNow().catch(() => ({ started: false })) : { started: false };
    return c.json({ closed: true, retrying, runStarted: run.started });
  });
  // Events: frame, page, ping; "retry" when the browser has no page yet or its
  // page closed (the viewer reconnects); "gone" when the browser has closed.
  api.get("/live/:id/stream", (c) => {
    requirePerson(ctx.actor, "watch the agent's browser");
    const b = liveOr404(c.req.param("id"));
    if (c.req.query("again") !== "1") {
      audit(ctx.db, ctx.actor, "browser.live.watch", "browser", b.id, {
        kind: b.kind,
        ...(b.run ? { run: b.run } : {}),
      });
    }
    return streamSSE(c, async (stream) => {
      const push = (event: string, data: string) => void stream.writeSSE({ event, data });
      const w = await watcher(b);
      if (!w) {
        await stream.writeSSE({ event: findLive(liveDir, b.id) ? "retry" : "gone", data: "{}" });
        return;
      }
      let closed = false;
      const onEvent = (e: string, d: string) => {
        if (e === "closed") closed = true;
        else push(e, d);
      };
      w.send.add(onEvent);
      const done = new Promise<void>((resolve) => stream.onAbort(() => resolve()));
      // Ends when the person leaves, the page closes, or the browser closes.
      while (!stream.aborted && !closed && findLive(liveDir, b.id)) {
        if (b.kind === "person") touchPerson();
        await Promise.race([done, Bun.sleep(5_000)]);
        push("ping", "{}"); // keeps the connection open while the page doesn't change
      }
      w.send.delete(onEvent);
      if (!w.send.size && !closed) {
        w.live.stop();
        watchers.delete(b.id);
      }
      // Awaited: the stream ends when this returns, and must carry the last word.
      if (!stream.aborted) await stream.writeSSE({ event: findLive(liveDir, b.id) ? "retry" : "gone", data: "{}" });
    });
  });
  api.post("/live/:id/input", async (c) => {
    requirePerson(ctx.actor, "use the agent's browser");
    const id = c.req.param("id");
    liveOr404(id);
    const w = await watchers.get(id);
    if (!w) throw new PdError("not_found", "Open the live view first.");
    w.live.input(await body(c, LiveInputBody));
    if (personBrowser?.id === id) touchPerson();
    return c.json({ ok: true });
  });
  api.delete("/browser-profile", (c) => c.json(forgetBrowserProfile(ctx)));

  /* CAPTCHAs: the optional local vision model ------------------------------ */

  // One download at a time; it can take many minutes, so the screen asks how it's going.
  let pull: { state: "pulling" | "done" | "failed"; message: string } | null = null;
  api.get("/captcha", (c) => c.json({ ...describeCaptchaModel(ctx), pull }));
  api.put("/captcha/model", async (c) => {
    pull = null;
    return c.json(setCaptchaModel(ctx, await body(c, CaptchaModelBody)));
  });
  api.delete("/captcha/model", (c) => {
    pull = null;
    return c.json(clearCaptchaModel(ctx));
  });
  api.get("/captcha/model/status", async (c) => c.json(await captchaModelStatus(ctx)));
  api.post("/captcha/model/pull", (c) => {
    if (pull?.state === "pulling") return c.json({ pull });
    const model = getCaptchaModel(ctx);
    if (!model) throw new PdError("no_captcha_model", "Choose a model first.");
    pull = { state: "pulling", message: `Downloading ${model.model}. This can take a while.` };
    const mine = pull;
    pullCaptchaModel(ctx)
      .then(() => {
        if (pull === mine) pull = { state: "done", message: `${model.model} is downloaded.` };
      })
      .catch((e: Error) => {
        if (pull === mine) pull = { state: "failed", message: e.message };
      });
    return c.json({ pull }, 202);
  });

  api.get("/agent", (c) => c.json(describeAgent(ctx)));
  // The key comes in once and is sealed; no route ever sends it back.
  api.put("/agent", async (c) => c.json(setAgentConfig(ctx, await body(c, AgentBody))));
  api.post("/agent/test", async (c) => c.json(await testAgent(ctx)));
  // Settings > AI agent > "An agent you run": what to give it, to copy or download.
  const external = () => {
    if (!opts.externalAgent) throw new PdError("not_available", "This dashboard can't make an agent's settings.");
    return opts.externalAgent;
  };
  api.get("/agent/external", (c) => {
    // The helper says where Broker Break is, so an agent started anywhere finds compose.yaml.
    const { dir, os } = helperStatus(ctx);
    const composeFile = dir ? `${dir}${os === "windows" ? "\\" : "/"}compose.yaml` : undefined;
    return c.json({ ...external().config(composeFile), composeFile: composeFile ?? null });
  });
  api.get("/agent/external/instructions", (c) =>
    c.body(external().instructions(), 200, {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": 'attachment; filename="broker-break-agent.md"',
    }),
  );
  api.post("/agent/saved/:id/use", (c) => c.json(useSavedAgent(ctx, c.req.param("id"))));
  api.delete("/agent/saved/:id", (c) => c.json(forgetSavedAgent(ctx, c.req.param("id"))));

  /* Updates and the helper on this computer ------------------------------ */

  // GitHub is asked at most once an hour, unless a person clicks "Check again".
  let updates: { at: number; info: Promise<UpdateInfo> } | null = null;
  const findUpdate = opts.checkForUpdate ?? (() => checkForUpdate());
  api.get("/updates", async (c) => {
    if (!updates || Date.now() - updates.at > 3_600_000 || c.req.query("refresh") === "1") {
      const info = findUpdate();
      updates = { at: Date.now(), info };
      // A failed check is asked again next time, not kept for an hour.
      info.catch(() => {
        if (updates?.info === info) updates = null;
      });
    }
    try {
      return c.json({ installed: installedVersion(), update: await updates.info, error: null });
    } catch (e) {
      return c.json({ installed: installedVersion(), update: null, error: (e as Error).message });
    }
  });
  api.get("/helper", (c) => c.json(helperStatus(ctx)));
  api.post("/helper/jobs", async (c) => {
    const { action } = await body(c, HelperJobBody);
    return c.json(requestHelperJob(ctx, action));
  });
  api.get("/host-settings", (c) => c.json(currentHostSettings()));
  api.put("/host-settings", async (c) => c.json(applyHostSettings(ctx, await body(c, HostSettingsBody))));
  // Settings > Passphrase. null takes it off.
  api.get("/vault", (c) => c.json({ passphrase: hasPassphrase(ctx) }));
  api.put("/vault", async (c) => {
    // Typed again, as for the recovery code: this changes how the whole install is protected.
    const { passphrase, password } = await body(c, VaultBody);
    await sessions.checkPassword(password);
    return c.json(setVaultPassphrase(ctx, passphrase));
  });
  api.get("/helper/setup/:os", (c) => {
    const os = HELPER_OS.find((o) => o === c.req.param("os"));
    if (!os) throw new PdError("not_found", "No helper for that computer.");
    const file = helperSetupDownload(os as HelperOs);
    return c.body(new Uint8Array(file.bytes), 200, {
      "Content-Type": file.type,
      "Content-Disposition": `attachment; filename="${file.name}"`,
    });
  });

  // The helper itself: no session, its token instead. Not under /api, so the
  // dashboard's session rules don't apply, and nothing here gives out data.
  const helper = new Hono();
  helper.use("*", helperGuard(opts.helperTokenHash ?? helperTokenHash()));
  helper.post("/check-in", async (c) => c.json(helperCheckIn(ctx, await body(c, HelperCheckInBody))));
  // What an apply job writes, as lines the helper checks one by one.
  helper.post("/jobs/:id/plan", (c) => c.text(helperPlan(ctx, c.req.param("id"))));
  helper.post("/jobs/:id", bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    const state = HelperProgressState.safeParse(c.req.query("state"));
    if (!state.success) throw new PdError("bad_request", "state must be running, done or failed.");
    return c.json(helperProgress(ctx, c.req.param("id"), { state: state.data, log: await c.req.text() }));
  });
  app.route("/helper", helper);

  /* Signing in to an opt-out inbox, its certificate and how letters are addressed --- */

  // The inbox a person just connected is read right away, so its page shows whether it works. Any failure is recorded there.
  const checkInboxNow = (personId: string) => {
    checkMail(ctx, new Date(), opts.mail?.fetch, { personId }).catch((e: Error) =>
      console.error(`mail: the first check of an inbox failed (${e.name})`),
    );
  };
  // How a sign-in stands and which client IDs are saved (PUT /credentials/microsoft_mail or google_mail saves one).
  api.get("/people/:id/mailbox/sign-in", (c) =>
    c.json({ ...mailSignIn(ctx, c.req.param("id")), providers: mailProviders(ctx) }),
  );
  api.post("/people/:id/mailbox/sign-in", async (c) => {
    const input = { ...(await body(c, MailSignInBody)), dashboardPort: dashboardPort(c) };
    return c.json(await startMailSignIn(ctx, c.req.param("id"), input, opts.mail?.oauth));
  });
  api.post("/people/:id/mailbox/sign-in/check", async (c) => {
    const id = c.req.param("id");
    const before = mailSignIn(ctx, id).state;
    const now = await checkMailSignIn(ctx, id, opts.mail?.oauth);
    if (before === "waiting" && now.state === "done") checkInboxNow(id);
    return c.json(now);
  });
  // Google's page ended on an address this browser couldn't open: the person pastes it.
  api.post("/people/:id/mailbox/sign-in/finish", async (c) => {
    const { address } = await body(c, MailSignInAddressBody);
    const { personId, ...ended } = await finishMailSignIn(ctx, address, {
      ...opts.mail?.oauth,
      personId: c.req.param("id"),
    });
    if (ended.state === "done") checkInboxNow(personId);
    return c.json(ended);
  });
  api.delete("/people/:id/mailbox/sign-in", (c) => c.json(cancelMailSignIn(ctx, c.req.param("id"))));
  api.put("/people/:id/mailbox/certificate", async (c) => {
    const id = c.req.param("id");
    const saved = setMailboxCertificate(ctx, id, (await body(c, CertificateBody)).certificate);
    checkInboxNow(id);
    return c.json(saved);
  });
  api.delete("/people/:id/mailbox/certificate", (c) => c.json(setMailboxCertificate(ctx, c.req.param("id"), null)));
  api.get("/people/:id/addresses", (c) => c.json(addressChoice(ctx, c.req.param("id"))));
  api.put("/people/:id/addresses", async (c) =>
    c.json(setAddressChoice(ctx, c.req.param("id"), await body(c, AddressChoiceBody))),
  );

  // Where Google sends the browser back. No session: the cookie isn't sent on a visit from another site (and belongs
  // to whichever name the dashboard was opened under), so the sign-in's own random state is what lets this through.
  app.get("/", async (c, next) => {
    const { state, code, error } = c.req.query();
    if (!state || !(code || error)) return next();
    c.header("Cache-Control", "no-store");
    try {
      const { personId, ...ended } = await finishMailSignIn(ctx, c.req.url, opts.mail?.oauth);
      if (ended.state !== "done") return c.text(ended.problem ?? "The sign-in didn't work.", 400);
      checkInboxNow(personId);
      return c.text("Signed in. Close this page and go back to Broker Break.");
    } catch (e) {
      if (e instanceof PdError) return c.text(e.message, 400);
      throw e;
    }
  });

  /* The one switch, and what the letters to companies did */

  api.get("/autopilot", (c) => c.json(autopilotStatus(ctx)));
  api.put("/autopilot", async (c) => {
    const { on } = await body(c, AutopilotBody);
    const status = setAutopilot(ctx, on);
    // It starts now, not at the next hourly check.
    if (on) await opts.runNow?.();
    return c.json(status);
  });

  /* The monthly results message */

  api.get("/monthly", (c) => c.json(monthlyStatus(ctx)));
  api.put("/monthly", async (c) => c.json(setMonthlyChoice(ctx, await body(c, MonthlyBody))));
  // Where it's emailed, for the form to show. Logged, since it's personal.
  api.get("/monthly/email", (c) => c.json(monthlyEmail(ctx)));
  api.get("/monthly/preview", (c) => {
    const channel = MESSAGE_CHANNELS.find((m) => m === c.req.query("channel")) ?? "email";
    return c.json(monthlyPreview(ctx, channel, c.req.query("tz") ?? "UTC"));
  });
  api.post("/monthly/test", async (c) => c.json(await testMonthlyMessage(ctx, new Date(), opts.monthly)));
  api.post("/monthly/retry", async (c) => c.json(await retryMonthlyMessage(ctx, new Date(), opts.monthly)));

  api.get("/companies", (c) =>
    c.json({ ...companyListState(ctx), companies: listCompanies(ctx), lettersPerDay: LETTERS_PER_DAY }),
  );
  api.put("/companies/:slug/ask", async (c) =>
    c.json(askCompany(ctx, c.req.param("slug"), (await body(c, AskCompanyBody)).ask)),
  );
  api.put("/companies/choice", async (c) => c.json(setCompanyChoice(ctx, await body(c, CompanyChoiceBody))));
  api.get("/cases", (c) => {
    const personId = c.req.query("person");
    return c.json({ cases: listCases(ctx, { personId }), counts: caseCounts(ctx, personId) });
  });
  api.get("/cases/:id", (c) => c.json(getCase(ctx, c.req.param("id"))));
  // Holds the person's name; each look is logged. Nothing here files it.
  api.get("/cases/:id/complaint", (c) => c.json(complaintFor(ctx, c.req.param("id"))));
  api.get("/letters/blank/:state", (c) => c.json(blankLetter(c.req.param("state"))));
  api.get("/people/:id/letters/:slug", (c) => c.json(letterFor(ctx, c.req.param("id"), c.req.param("slug"))));
  api.get("/reply-rules", (c) => c.json({ rules: taughtRules(ctx), meanings: RULE_MEANINGS }));
  api.post("/reply-rules", async (c) => c.json({ rules: teachReply(ctx, await body(c, ReplyRuleBody)) }));
  api.delete("/reply-rules", async (c) => c.json({ rules: forgetReply(ctx, (await body(c, PhraseBody)).phrase) }));

  /* One-time steps, removed listings in search, coverage and the report to share */

  api.get("/people/:id/once-steps", (c) => c.json(listOnceSteps(ctx, c.req.param("id"))));
  api.put("/people/:id/once-steps/accounts", async (c) =>
    c.json(setAccounts(ctx, c.req.param("id"), await body(c, AccountsBody))),
  );
  api.put("/people/:id/once-steps/:step", async (c) => {
    const { mark } = await body(c, OnceMarkBody);
    return c.json(markOnceStep(ctx, c.req.param("id"), c.req.param("step"), mark));
  });
  // The removed pages' addresses, which hold names; each look is logged.
  api.get("/people/:id/search-leftovers", (c) => c.json(leftoverLinks(ctx, c.req.param("id"))));
  api.get("/people/:id/report/shareable", (c) => {
    const { report, text } = shareableReport(ctx, c.req.param("id"));
    return c.req.query("format") === "text" ? c.text(text) : c.json({ report, text });
  });
  api.get("/coverage", (c) => c.json(coverageByState(ctx)));
  api.get("/coverage/:state", (c) => c.json(coverageFor(ctx, c.req.param("state"))));
  // The password is checked and dropped: never stored, logged or sent anywhere (see password-check.ts).
  let passwordChecks: number[] = [];
  api.post("/password-check", async (c) => {
    requirePerson(ctx.actor, "check a password");
    const { password } = await body(c, PasswordCheckBody);
    const now = Date.now();
    passwordChecks = passwordChecks.filter((at) => at > now - PASSWORD_CHECK_WINDOW_MS);
    if (passwordChecks.length >= MAX_PASSWORD_CHECKS) {
      throw new PdError("too_many_checks", "That's a lot of checks at once. Wait a minute and try again.");
    }
    passwordChecks.push(now);
    return c.json({ count: await passwordLeaks(password, opts.passwordFetch) });
  });

  app.route("/api", api);

  app.all("/api/*", (c) => c.json({ error: { code: "not_found", message: "No such API route." } }, 404));
  if (opts.webDir) serveWeb(app, opts.webDir);
  return app;
}
