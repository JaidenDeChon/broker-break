import {
  type Actor,
  listListings,
  listPeople,
  listTasks,
  MATCH_SIGNALS,
  nextJob,
  openContext,
  PdError,
  reportJob,
  resolvePaths,
  type ScanReport,
  status,
} from "@broker-break/core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/**
 * The pd commands as MCP tools, over stdio. There's deliberately no tool to
 * finish tasks: match reviews and other human steps are for people. Same rules and same audit log as
 * the CLI; nothing here reveals identifier values beyond what a job hands out.
 */
export async function serveMcp(actor: Actor, opts: { maxJobs?: number } = {}) {
  let issued = 0;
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

  server.registerTool(
    "next_job",
    {
      title: "Get the next due job",
      description:
        "Returns the next due job with only the data it needs, or {job: null} when nothing is due. Follow the playbook the job names (agents/skills/scan.md for scans).",
      inputSchema: {
        person: z.string().optional().describe("only jobs for this person id"),
        kind: z.enum(["scan", "optout", "confirm"]).optional(),
      },
    },
    async ({ person, kind }) =>
      reply(() => {
        if (opts.maxJobs !== undefined && issued >= opts.maxJobs) {
          return { job: null, reason: `This run's limit of ${opts.maxJobs} jobs is reached.` };
        }
        const result = nextJob(ctx, { personId: person, kind });
        if (result.job) issued++;
        return result;
      }),
  );

  server.registerTool(
    "report_job",
    {
      title: "Report a job's outcome",
      description:
        "Record what a job found. result is found, not_found, blocked (CAPTCHA, login wall, bot check) or error. found needs listings with url, matched (kinds like name, city, age; never values), confidence 0-100, and optional evidence (a file path to a screenshot).",
      inputSchema: {
        job: z.string().describe("the job id, like scn_..."),
        result: z.enum(["found", "not_found", "blocked", "error"]),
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
      },
    },
    async ({ job, result, listings }) => reply(() => reportJob(ctx, job, { result, listings } as ScanReport)),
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
    "list_people",
    {
      title: "People this install protects",
      description: "Ids, display names, states and identifier counts. No identifier values.",
    },
    async () => reply(() => listPeople(ctx)),
  );

  await server.connect(new StdioServerTransport());
}
