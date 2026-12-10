import { z } from "zod";
import { IDENTIFIER_KINDS, OPT_OUT_METHODS } from "../db/schema";
import { ENABLED_JURISDICTIONS, JURISDICTIONS } from "../jurisdictions";

/**
 * One file per broker in brokers/<slug>.yaml. Written fresh for this repo;
 * facts may come from public sources such as BADBOOL, which each file cites
 * under `sources`, but their wording is not copied.
 */

/**
 * Placeholders a search URL may use. Values are URL-encoded. The *_slug forms
 * are lowercase and dash-joined ("jane-doe", "tempe-az") for sites that put
 * names in the path.
 */
export const SEARCH_PLACEHOLDERS = [
  "first",
  "middle",
  "last",
  "full_name",
  "name_slug",
  "city",
  "city_slug",
  "state",
  "phone",
  "email",
] as const;
const placeholder = z.enum(SEARCH_PLACEHOLDERS);

export const BROKER_CATEGORIES = [
  "people_search",
  "marketing",
  "background_check",
  "genealogy",
  "public_records",
  "face_search",
  "search_engine",
  "b2b",
] as const;
export const SEARCH_BY = ["name", "phone", "email", "address"] as const;
/** What an opt-out may be handed: the person's identifier kinds, the listing's address and their opt-out alias. */
export const OPT_OUT_NEEDS = [...IDENTIFIER_KINDS, "listing_url", "optout_email"] as const;

const step = z.discriminatedUnion("action", [
  z.object({ action: z.literal("navigate"), url: z.url() }),
  z.object({
    action: z.literal("fill"),
    field: z.string(),
    value: z.string().describe("Literal text or {placeholder}"),
  }),
  z.object({ action: z.literal("click"), target: z.string() }),
  z.object({ action: z.literal("select_listing"), hint: z.string().optional() }),
  z.object({ action: z.literal("capture"), what: z.enum(["screenshot", "html", "confirmation"]) }),
  z.object({
    action: z.literal("human"),
    task: z.enum(["captcha", "phone", "id_upload", "payment", "approve"]),
    say: z.string(),
  }),
  z.object({ action: z.literal("wait_for_email"), from: z.string().optional(), subject_hint: z.string().optional() }),
  z.object({ action: z.literal("note"), text: z.string() }),
]);

export const brokerSchema = z
  .object({
    slug: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "lowercase letters, digits and dashes"),
    name: z.string().min(1),
    domain: z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, "a bare domain like example.com"),
    category: z.enum(BROKER_CATEGORIES),
    tier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    /** Slug of the parent company's broker file, when one opt-out covers several brands. */
    parent: z.string().optional(),
    /** Brand sites covered by this broker's opt-out. */
    covers: z.array(z.string()).default([]),
    /** How to look for a listing. Omit for brokers that can't be searched (marketing data); they get opt-outs only. */
    search: z
      .object({
        url: z.string().describe("May contain {placeholders}"),
        by: z.array(z.enum(SEARCH_BY)).min(1),
        match_hints: z.array(z.string()).default([]),
        /** Searching needs a login. Agents don't create or use accounts, so these aren't scanned automatically. */
        requires_account: z.boolean().default(false),
      })
      .optional(),
    opt_out: z.object({
      method: z.enum(OPT_OUT_METHODS),
      url: z.url().optional(),
      email: z.email().optional(),
      phone: z.string().optional(),
      /** Identifier kinds the form asks for. Only these are handed to the agent. */
      needs: z.array(z.enum(OPT_OUT_NEEDS)).default([]),
      needs_email_confirm: z.boolean().default(false),
      /** The emailed link opens a second form that finishes the opt-out, so the confirm job gets the form's fields too. */
      confirm_form: z.boolean().default(false),
      needs_id: z.boolean().default(false),
      one_per_email: z.boolean().default(false),
      captcha: z.boolean().default(false),
      legal_basis: z.enum(["voluntary", "state_law"]).default("voluntary"),
      /**
       * Whose opt-outs the site honors. "privacy_law_states" means it has been
       * seen refusing residents of states without a privacy law, like Arizona.
       */
      honors: z.enum(["everyone", "privacy_law_states"]).default("everyone"),
      steps: z.array(step).default([]),
    }),
    recheck_days: z.number().int().min(1).max(90),
    turnaround_days: z.number().int().positive().optional(),
    /** States this entry covers. Leave it out for a national site: it then covers every enabled state. */
    jurisdictions: z.array(z.enum(Object.keys(JURISDICTIONS) as [keyof typeof JURISDICTIONS])).optional(),
    /** Which values are confirmed on the live site, and when. */
    verified: z.object({ on: z.iso.date(), by: z.string() }).optional(),
    sources: z.array(z.object({ title: z.string(), url: z.url() })).min(1),
    notes: z.string().optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (b.opt_out.method === "form" && !b.opt_out.url) {
      ctx.addIssue({ code: "custom", path: ["opt_out", "url"], message: "form opt-outs need a url" });
    }
    if (b.opt_out.method === "email" && !b.opt_out.email) {
      ctx.addIssue({ code: "custom", path: ["opt_out", "email"], message: "email opt-outs need an email" });
    }
    if (b.opt_out.method === "parent" && !b.parent) {
      ctx.addIssue({
        code: "custom",
        path: ["parent"],
        message: "opting out through a parent needs the parent's slug",
      });
    }
    if (b.opt_out.confirm_form && !b.opt_out.needs_email_confirm) {
      ctx.addIssue({
        code: "custom",
        path: ["opt_out", "confirm_form"],
        message: "a form behind the emailed link needs needs_email_confirm",
      });
    }
    if (b.category === "face_search" && b.search) {
      // Agents don't search by face, so these sites get one person-run opt-out and no scans or rechecks.
      ctx.addIssue({ code: "custom", path: ["search"], message: "face search sites can't have a search" });
    }
    const placeholders = [...(b.search?.url ?? "").matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
    for (const p of placeholders) {
      if (!placeholder.safeParse(p).success) {
        ctx.addIssue({ code: "custom", path: ["search", "url"], message: `unknown placeholder {${p}}` });
      }
    }
  });

export type BrokerEntry = z.infer<typeof brokerSchema>;

/**
 * Whether an entry covers people who live in this state. An entry without a
 * list covers every enabled state, read at call time, so enabling a state
 * needs no catalog change.
 */
export const coversJurisdiction = (entry: BrokerEntry, jurisdiction: string) =>
  entry.jurisdictions
    ? entry.jurisdictions.includes(jurisdiction as never)
    : ENABLED_JURISDICTIONS.has(jurisdiction as never);
