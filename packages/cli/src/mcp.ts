import { mkdirSync } from "node:fs";
import { clearLiveOverlays, type LiveBrowser, listLive, showLiveWall, signalForJob } from "@broker-break/browser";
import {
  type Actor,
  addRunJob,
  adWallPolicy,
  askCaptchaModel,
  askForHandoff,
  BOT_CHECK_KINDS,
  BOT_CHECK_VENDORS,
  CAPTCHA_KINDS,
  CAPTCHA_TRIES,
  expireHandoff,
  getCase,
  HANDOFF_MINUTES,
  HUMAN_STEPS,
  handoffFor,
  JOB_KINDS,
  listCases,
  listListings,
  listPeople,
  listTasks,
  MATCH_SIGNALS,
  nextJob,
  openContext,
  openHandoff,
  PdError,
  REPORT_RESULTS,
  type Report,
  RunLog,
  reportJob,
  resolvePaths,
  resolveSetting,
  SKIPPED_BLOCKS,
  status,
  waitForHandoff,
} from "@broker-break/core";
import { liveBrowsersDir } from "@broker-break/core/browser-profile";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/**
 * The pd commands as MCP tools, over stdio. There's deliberately no tool to
 * finish tasks: match reviews and other human steps are for people. Same rules and same audit log as
 * the CLI; nothing here reveals identifier values beyond what a job hands out.
 */
export async function serveMcp(actor: Actor, opts: { maxJobs?: number; filesDir?: string; run?: string } = {}) {
  let issued = 0;
  // A folder under /tmp, like an external agent's, is gone after a container restart.
  if (opts.filesDir) mkdirSync(opts.filesDir, { recursive: true, mode: 0o700 });
  const ctx = await openContext(resolvePaths(), actor);
  const server = new McpServer({ name: "broker-break", version: "0.1.0" });

  const reply = (fn: () => unknown) => {
    try {
      return { content: [{ type: "text" as const, text: JSON.stringify(fn()) }] };
    } catch (e) {
      const error =
        e instanceof PdError
          ? { code: e.code, message: e.message, details: e.details }
          : { code: "internal", message: String(e) };
      return { content: [{ type: "text" as const, text: JSON.stringify({ error }) }], isError: true };
    }
  };

  /**
   * Does something to the page the run's browser shows, and answers for
   * `reply`. What goes wrong is said to the agent and in the run's log.
   */
  const onShownPage = async <T>(what: string, act: (live: LiveBrowser, log: RunLog) => Promise<T>) => {
    try {
      const run = opts.run;
      const live = run ? listLive(liveBrowsersDir(ctx.paths.dataDir)).find((b) => b.run === run) : undefined;
      if (!run || !live) {
        throw new PdError(
          "no_live_browser",
          "Only in runs pd started. Close the box with its own close button instead, if it has one.",
        );
      }
      const log = new RunLog(ctx, run);
      const ok = await act(live, log).catch((e: Error) => {
        if (e instanceof PdError) throw e;
        log.note(`Couldn't ${what}`, e.message);
        throw new PdError("page_failed", `Couldn't ${what}: ${e.message}`);
      });
      return () => ok;
    } catch (e) {
      return () => {
        throw e;
      };
    }
  };

  server.registerTool(
    "next_job",
    {
      title: "Get the next due job",
      description:
        "Returns the next due job with only the data it needs, or {job: null} when nothing is due. Follow the playbook the job names: scan.md, recheck.md, opt-out.md, confirm-email.md, discover.md, watch.md or draft.md in agents/skills.",
      inputSchema: {
        person: z.string().optional().describe("only jobs for this person id"),
        kind: z.enum(JOB_KINDS).optional(),
      },
    },
    async ({ person, kind }) =>
      reply(() => {
        if (opts.maxJobs !== undefined && issued >= opts.maxJobs) {
          return { job: null, reason: `This run's limit of ${opts.maxJobs} jobs is reached.` };
        }
        const result = nextJob(ctx, { personId: person, kind, filesDir: opts.filesDir, pace: true });
        if (opts.filesDir) {
          try {
            signalForJob(opts.filesDir, result.job?.kind, resolveSetting(ctx, "agent.privacy_signal"));
          } catch (e) {
            // The job is handed out either way.
            const why = (e as Error).message;
            console.error("mcp: couldn't set the privacy signal:", why);
            if (opts.run) new RunLog(ctx, opts.run).note("Couldn't set the browser's privacy signal", why);
          }
        }
        if (result.job) {
          issued++;
          // The agent run that started this server counts the job; a failure to count it doesn't lose the job.
          if (opts.run) {
            try {
              addRunJob(ctx, opts.run, result.job.id);
            } catch (e) {
              console.error("mcp: couldn't add the job to its run:", (e as Error).message);
            }
          }
        }
        return result;
      }),
  );

  server.registerTool(
    "report_job",
    {
      title: "Report a job's outcome",
      description:
        "Record what a job did. Scans and rechecks (scn_...): result found, not_found, blocked (CAPTCHA, login wall, bot check; with captcha when it was one) or error; found needs listings with url, matched (kinds like name, city, age; never values), confidence 0-100, and optional evidence (a screenshot path). Opt-outs (opt_...): result submitted, awaiting_confirmation (the site emails a link), needs_human (with step), refused, blocked or error, with optional confirmationRef and evidence. Confirm jobs (cnf_...): confirmed, blocked, expired (the link no longer works) or error. Web searches (dsc_...): like scans, with pages on any site as listings. Broker watches (wch_...): found with brokers (name and bare domain), not_found, blocked or error. Drafts (drf_...): found with entry (name, category, optional search, opt_out), not_found (no opt-out on the site), blocked or error.",
      inputSchema: {
        job: z.string().describe("the job id, like scn_... or opt_..."),
        result: z.enum(REPORT_RESULTS as [string, ...string[]]),
        listings: z
          .array(
            z.object({
              url: z.string(),
              matched: z.array(z.enum(MATCH_SIGNALS)),
              confidence: z.number().min(0).max(100),
              evidence: z.string().optional(),
            }),
          )
          .optional(),
        brokers: z
          .array(z.object({ name: z.string().max(80), domain: z.string().max(253) }))
          .optional()
          .describe("broker watches: data brokers missing from the catalog"),
        entry: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("drafts: the site's catalog entry, as agents/skills/draft.md describes"),
        confirmationRef: z.string().max(64).optional().describe("opt-outs: the confirmation number shown, if any"),
        evidence: z.string().optional().describe("opt-outs: screenshot of the confirmation page"),
        step: z.enum(HUMAN_STEPS).optional().describe("opt-outs with needs_human: what the person has to do"),
        botCheck: z
          .object({ vendor: z.enum(BOT_CHECK_VENDORS), kind: z.enum(BOT_CHECK_KINDS) })
          .optional()
          .describe(
            "scans and opt-outs with blocked: whose bot check stopped you (from the page's text, scripts and challenge frames; unknown if you can't tell) and what kind it was",
          ),
        captcha: z
          .object({
            kind: z.enum(CAPTCHA_KINDS),
            prompt: z.string().max(400),
            tries: z.array(z.string().max(400)).max(CAPTCHA_TRIES).optional(),
            picture: z.string().optional(),
          })
          .optional()
          .describe(
            "scans and opt-outs with blocked: the CAPTCHA you couldn't pass. kind text, pick_images, checkbox (one tick, tries [\"ticked the box once\"]) or other; prompt as the site worded it; tries are your answers in words; picture is a screenshot of only the first puzzle's element, never the page: it is sent to Discord",
          ),
      },
    },
    async ({ job, ...report }) =>
      reply(() => reportJob(ctx, job, report as Report, new Date(), { filesDir: opts.filesDir })),
  );

  server.registerTool(
    "ask_captcha_model",
    {
      title: "Ask the local CAPTCHA model",
      description:
        "When next_job's captcha.answeredBy is local_model: send a screenshot of only the puzzle and its instructions, and get an answer to try (characters, or square numbers counted left to right, top to bottom, from 1). Nothing leaves the household's machine.",
      inputSchema: {
        picture: z.string().describe("path of a .png, .jpg or .webp screenshot of the puzzle"),
        prompt: z.string().max(400).describe('the puzzle\'s instructions, like "Select all squares with crosswalks"'),
      },
    },
    async ({ picture, prompt }) => {
      const out = await askCaptchaModel(ctx, { picture, prompt, filesDir: opts.filesDir }).then(
        (ok) => () => ok,
        (e) => () => {
          throw e;
        },
      );
      return reply(out);
    },
  );

  server.registerTool(
    "wait_for_person",
    {
      title: "Hand a bot check to a person, and wait",
      description: `When a scan or opt-out is stuck on a bot check a person could pass but you can't (after your CAPTCHA tries, or a press-and-hold or slider): asks the household to pass it in your browser, which they see live on the dashboard, and waits on the page you're on. Don't navigate or close the page while waiting. Returns answer done (re-read the page and carry on with the job), skip or timed_out (report the job blocked as usual), or waiting (call again with the same job and the task it returned; the whole wait is at most ${HANDOFF_MINUTES} minutes). Only in runs pd started, where your browser is shown live. Never for an access-denied page (blocked_page), an email wall or a sign-in wall: nobody can pass those, so report the job blocked at once; this tool refuses them.`,
      inputSchema: {
        job: z.string().describe("the scn_... or opt_... job you're on"),
        task: z.string().optional().describe("when calling again after waiting: the task the last call returned"),
        botCheck: z
          .object({ vendor: z.enum(BOT_CHECK_VENDORS), kind: z.enum(BOT_CHECK_KINDS) })
          .optional()
          .describe("whose bot check it is and what kind, as for report_job"),
      },
    },
    async ({ job, task, botCheck }) => {
      const out = await (async () => {
        const run = opts.run;
        const skip = botCheck ? SKIPPED_BLOCKS[botCheck.kind] : undefined;
        if (skip) {
          throw new PdError(
            "not_for_a_person",
            `Don't wait for a person here: ${skip}, and nobody can get past that in your browser. Report the job blocked now with this botCheck and move on.`,
          );
        }
        if (!run || !listLive(liveBrowsersDir(ctx.paths.dataDir)).some((b) => b.run === run)) {
          throw new PdError("no_live_browser", "Nobody can see your browser in this run; report the job blocked.");
        }
        // Calling again: the same handoff, even if the person answered between calls.
        const again = task ? handoffFor(ctx, { run, job, task }) : undefined;
        let taskId = again?.id;
        if (!taskId) {
          const open = openHandoff(ctx, run);
          if (open && open.jobId !== job) expireHandoff(ctx, open.id); // the agent moved on from that job
          taskId = open && open.jobId === job ? open.id : askForHandoff(ctx, { job, run, botCheck }).taskId;
        }
        return { answer: await waitForHandoff(ctx, taskId), task: taskId };
      })().then(
        (ok) => () => ok,
        (e) => () => {
          throw e;
        },
      );
      return reply(out);
    },
  );

  server.registerTool(
    "clear_overlays",
    {
      title: "Clear what covers the page",
      description:
        "Hides what sits over your current page and gets in the way: a newsletter or app pop-up, a dimmed backdrop, a cookie banner with no way to turn it down, an ad wall that wasn't hidden by itself, and lets the page scroll again. Use it instead of pressing anything on such a box (never allow anything or give anything to make one go away). For a cookie banner, press its most private choice first (Reject, Do not sell); call this only if it has none. It never hides a bot check or anything with a field to fill: close those with their own close button. Returns what it hid, in words; take a fresh snapshot afterwards. If the page is still covered after two calls, stop trying and report the job. Only in runs pd started.",
      inputSchema: {},
    },
    async () => {
      const out = await onShownPage("clear what covered the page", async (live, log) => {
        const cleared = await clearLiveOverlays(live);
        const n = cleared.hidden.length;
        log.note(
          n
            ? `Cleared ${n === 1 ? "1 thing" : `${n} things`} covering the page`
            : cleared.unlocked
              ? "Let the page scroll again"
              : "Found nothing covering the page",
          [
            ...cleared.hidden.map((h) => `Hid ${h}`),
            ...(cleared.unlocked ? ["Let the page scroll and take clicks again."] : []),
          ].join("\n") || undefined,
        );
        return cleared;
      });
      return reply(out);
    },
  );

  /** Jobs that had their one ad. */
  const watched = new Set<string>();
  server.registerTool(
    "watch_ad",
    {
      title: "Watch the ad a site asks for",
      description:
        'Only when the job\'s adWalls is "watch", and the results stay out of reach with the ad wall hidden. Puts the wall back on your current page. Then take a fresh snapshot, press the wall\'s own "view a short ad" button once, wait for the ad to finish (browser_wait_for, up to 60 seconds), close it with its own close button and carry on. Never press the ad itself or anything it offers. Once per job; if the results still don\'t show, report the job blocked with botCheck {"vendor": "site", "kind": "ad_wall"}. Only in runs pd started.',
      inputSchema: { job: z.string().describe("the job you're on") },
    },
    async ({ job }) => {
      const out = await onShownPage("put the ad wall back", async (live, log) => {
        const move = 'Report the job blocked with botCheck {"vendor": "site", "kind": "ad_wall"} and move on.';
        if (adWallPolicy(ctx) === "skip") throw new PdError("ads_off", `This household doesn't watch ads. ${move}`);
        if (watched.has(job)) throw new PdError("ad_watched", `This job had its one ad. ${move}`);
        if (!(await showLiveWall(live))) {
          throw new PdError("no_ad_wall", "No ad wall was hidden on this page, so there's no ad to watch.");
        }
        watched.add(job);
        log.note("Put an ad wall back to watch its ad");
        return { wall: "shown" };
      });
      return reply(out);
    },
  );

  server.registerTool(
    "status",
    { title: "Summary counts", description: "People, brokers, listings by status, open tasks. No personal values." },
    async () => reply(() => status(ctx)),
  );

  server.registerTool(
    "list_tasks",
    { title: "Steps waiting on a person", description: "Open tasks such as match reviews and CAPTCHAs." },
    async () => reply(() => listTasks(ctx)),
  );

  server.registerTool(
    "list_listings",
    {
      title: "Listings found so far",
      description: "Status per broker. URLs are not included.",
      inputSchema: { person: z.string().optional() },
    },
    async ({ person }) => reply(() => listListings(ctx, { personId: person })),
  );

  server.registerTool(
    "list_requests",
    {
      title: "Letters to companies, and where each stands",
      description:
        "Privacy requests Broker Break sent by email or on a company's form: the company, the dates, the state (waiting, received, answered, reminded, final_notice, form or closed), the outcome (deleted, opted_out, no_record, refused, no_answer, form_filed or unreachable) and when it follows up next. The app writes, reads the answers and follows up by itself, so there's nothing for you to do about one. No letter text.",
      inputSchema: { person: z.string().optional().describe("only this person's") },
    },
    async ({ person }) => reply(() => listCases(ctx, { personId: person })),
  );

  server.registerTool(
    "request_history",
    {
      title: "One request, letter by letter",
      description:
        "Each letter and answer of one request by date, what the answer meant and what the app did about it. Never the text of an email: it can hold personal details.",
      inputSchema: { request: z.string().describe("the request's id, from list_requests") },
    },
    async ({ request }) => reply(() => getCase(ctx, request)),
  );

  server.registerTool(
    "list_people",
    {
      title: "People this install protects",
      description: "Ids, display names, states and identifier counts. No identifier values.",
    },
    async () => reply(() => listPeople(ctx)),
  );

  await server.connect(new StdioServerTransport());
}
