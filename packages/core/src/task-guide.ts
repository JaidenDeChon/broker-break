import { desc, eq } from "drizzle-orm";
import { audit, requirePerson } from "./audit";
import type { BrokerEntry } from "./catalog/schema";
import type { Context } from "./context";
import { broker, emailConfirmation, listing, task } from "./db/schema";
import { PdError } from "./errors";
import { entryOf } from "./job-common";
import { dueRechecks, searchInputs, searchUrlsFor } from "./scans";

/**
 * What a person needs to act on a task: the exact pages to open, the steps,
 * and whether it takes listing links back. Links hold names, so they're made
 * only for the dashboard and pd, never for agents or messaging channels.
 */

export interface TaskLink {
  label: string;
  url: string;
}

export interface TaskGuide {
  links: TaskLink[];
  steps: string[];
  /** The task takes the addresses of listings the person found (search tasks). */
  takesListingUrls: boolean;
}

type TaskRow = typeof task.$inferSelect;
type Step = BrokerEntry["opt_out"]["steps"][number];

const STEP_WORDS: Record<string, string> = {
  first: "first name",
  middle: "middle name",
  last: "last name",
  full_name: "full name",
  name: "name",
  city: "city",
  state: "state",
  phone: "phone number",
  email: "email address",
  address: "street address",
  dob: "date of birth",
  listing_url: "listing's address",
  optout_email: "opt-out email address",
};

/** A catalog step in words. Placeholders are named, never filled: the person knows their own details. */
function stepWords(s: Step): string | null {
  switch (s.action) {
    case "navigate":
      return `Go to ${s.url}.`;
    case "fill": {
      const names = [...s.value.matchAll(/\{(\w+)\}/g)].map((m) => STEP_WORDS[m[1]!] ?? m[1]!.replace(/_/g, " "));
      return names.length
        ? `Fill "${s.field}" with their ${names.join(" and ")}.`
        : `Fill "${s.field}" with "${s.value}".`;
    }
    case "click":
      return `Click "${s.target}".`;
    case "select_listing":
      return `Pick this person's listing${s.hint ? ` (${s.hint})` : ""}.`;
    case "human":
      return s.say;
    case "wait_for_email":
      return "Watch the opt-out inbox for the confirmation email and click its link.";
    case "note":
      return s.text;
    default:
      return null;
  }
}

/** Addresses written into a task's notes, like a setup page. */
const linksInNotes = (notes: string | null): TaskLink[] =>
  [...(notes ?? "").matchAll(/https?:\/\/[^\s"')]+/g)].flatMap((m) => {
    const url = m[0].replace(/[.,;:]+$/, "");
    const host = URL.parse(url)?.hostname;
    return host ? [{ label: `Open ${host.replace(/^www\./, "")}`, url }] : [];
  });

const site = (domain: string): TaskLink => ({ label: `Open ${domain}`, url: `https://${domain}` });

export function taskGuide(ctx: Context, t: TaskRow, now = new Date()): TaskGuide {
  const b = t.brokerSlug ? ctx.db.select().from(broker).where(eq(broker.slug, t.brokerSlug)).get() : undefined;
  const entry = b?.inCatalog ? entryOf(b) : undefined;
  const l = t.listingId ? ctx.db.select().from(listing).where(eq(listing.id, t.listingId)).get() : undefined;
  const listingLink: TaskLink[] = l
    ? [{ label: "Open the listing", url: ctx.vault.open(l.urlSealed, "listing.url") }]
    : [];
  const links: TaskLink[] = [];
  const steps: string[] = [];

  switch (t.kind) {
    case "search": {
      if (b && t.personId) {
        const urls = entry ? searchUrlsFor(entry, searchInputs(ctx, t.personId, entry)) : [];
        for (const [i, url] of urls.entries()) {
          links.push({ label: `Search ${b.domain}${urls.length > 1 ? ` (${i + 1})` : ""}`, url });
        }
        if (!urls.length) links.push(site(b.domain));
        // The same set a saved search settles.
        for (const r of dueRechecks(ctx, now, { personId: t.personId, brokerSlug: b.slug })) {
          links.push({
            label: "A listing that was opted out",
            url: ctx.vault.open(r.listing.urlSealed, "listing.url"),
          });
        }
      }
      steps.push(
        "Open the search. If the site asks you to prove you're human, do that; you're a person, so that's fine.",
        "A result is this person only if the name matches and one more thing does too: their age, a city they've lived in, or a relative.",
        "Open each result that's them and copy the address from the browser's address bar.",
        "Paste those addresses below and save them, or answer Not listed if none of the results are them.",
      );
      if (links.some((x) => x.label.startsWith("A listing"))) {
        steps.push("If a listing that was opted out is still up, include its address too; leave it out if it's gone.");
      }
      return { links, steps, takesListingUrls: true };
    }
    case "review_match":
      links.push(...listingLink);
      steps.push(
        "Open the listing.",
        "Answer Match if the name and at least one more detail (age, a city they've lived in, a relative) are this person. Otherwise answer Not them, and it's left alone.",
      );
      break;
    case "recheck":
      links.push(...listingLink);
      steps.push(
        `Sign in to ${b?.name ?? "the site"} and open the listing.`,
        "Answer Removed if it's gone, or Still listed if it's still there.",
      );
      break;
    case "off_catalog":
      links.push(...listingLink);
      if (b) links.push(site(b.domain));
      steps.push(
        "Open the page. If it isn't this person, answer Not them.",
        "If it is, look for the site's privacy or opt-out page (often linked at the bottom) and ask for removal there, then answer Done.",
      );
      break;
    case "new_broker":
      if (b) links.push(site(b.domain));
      steps.push(
        "Open the site. If it isn't a people-search or data broker site, answer Skip.",
        "Answer Draft to have an agent read the site's privacy and opt-out pages and write its entry. Nothing is used until you say yes to the draft.",
        "Or add it yourself under Settings > Broker catalog, if you already know how its opt-out works.",
      );
      break;
    case "approve":
      if (entry?.opt_out.url) links.push({ label: "The site's opt-out page", url: entry.opt_out.url });
      links.push(...listingLink);
      break;
    case "captcha":
    case "phone":
    case "id_upload":
    case "payment":
    case "manual": {
      const confirm = t.requestId
        ? ctx.db
            .select({ link: emailConfirmation.linkSealed })
            .from(emailConfirmation)
            .where(eq(emailConfirmation.requestId, t.requestId))
            .orderBy(desc(emailConfirmation.foundAt))
            .get()
        : undefined;
      if (confirm)
        links.push({ label: "Open the confirmation link", url: ctx.vault.open(confirm.link, "confirmation.link") });
      const o = entry?.opt_out;
      if (o?.url) links.push({ label: "Open the opt-out form", url: o.url });
      links.push(...listingLink);
      if (o?.email) links.push({ label: `Email ${o.email}`, url: `mailto:${o.email}` });
      if (o?.phone) links.push({ label: `Call ${o.phone}`, url: `tel:${o.phone.replace(/[^\d+]/g, "")}` });
      if (!links.length && b) links.push(site(b.domain));
      if (!confirm && o) {
        if (l && o.needs.includes("listing_url")) steps.push("Have the listing's address ready: the form asks for it.");
        steps.push(...o.steps.map(stepWords).filter((s): s is string => Boolean(s)));
      }
      steps.push("Answer Done once the request is sent, or Skip to give up on this site.");
      break;
    }
    case "draft_review":
      if (b) links.push(site(b.domain));
      break;
    default:
      links.push(...listingLink);
  }
  // Pages the notes name (a setup page, an opt-out address), once.
  for (const n of linksInNotes(t.notes)) if (!links.some((x) => x.url === n.url)) links.push(n);
  return { links, steps, takesListingUrls: false };
}

/**
 * Where the agent's browser opens for a person working on a task: the task's
 * first page (a search or the opt-out form), else the site's home page.
 */
export function taskBrowserTarget(ctx: Context, taskId: string): { url: string; site: string } {
  requirePerson(ctx.actor, "open the agent's browser");
  const t = ctx.db.select().from(task).where(eq(task.id, taskId)).get();
  if (!t) throw new PdError("task_not_found", `No task ${taskId}.`);
  const b = t.brokerSlug ? ctx.db.select().from(broker).where(eq(broker.slug, t.brokerSlug)).get() : undefined;
  if (!b) throw new PdError("invalid_args", "This task isn't about a site.");
  const url = taskGuide(ctx, t).links.find((l) => /^https:\/\//.test(l.url))?.url ?? `https://${b.domain}/`;
  audit(ctx.db, ctx.actor, "browser.live.open", "task", taskId, { broker: b.slug });
  return { url, site: b.domain };
}
