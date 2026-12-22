import { Link } from "@tanstack/react-router";
import { ExternalLink, ListPlus, MonitorPlay, ShieldAlert } from "lucide-react";
import { useId, useState } from "react";
import { api, type Task, useChange } from "../lib/api";
import { useNames } from "../lib/people";
import { humanize, shortDate } from "../lib/utils";
import { BlockLadder } from "./block-ladder";
import { EmailThreadLink } from "./email-link";
import { LiveBrowser, useLiveBrowsers } from "./live-browser";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { FormError, Label, Textarea, useFieldError } from "./ui/form";

/** Each kind of task in a few words: what the person is asked. */
export const TASK_KIND_LABEL: Record<Task["kind"], string> = {
  review_match: "Is this them?",
  approve: "OK to send the ID?",
  captcha: "Solve a puzzle",
  phone: "Make a call",
  id_upload: "Upload an ID",
  payment: "Payment asked",
  manual: "Do it by hand",
  recheck: "Check by hand",
  notice: "Heads up",
  off_catalog: "Not in the catalog",
  setup: "One-time setup",
  draft_review: "Use this draft?",
  search: "Search by hand",
  new_broker: "Add to the catalog?",
  take_over: "The agent is waiting for you",
};

/** Words on the answer buttons, where humanize alone reads oddly. */
const DECISION_LABEL: Record<string, string> = {
  not_match: "Not them",
  not_me: "Not them",
  not_listed: "Not listed",
  still_listed: "Still listed",
  dont_use: "Don't use",
};

/** Addresses pasted one per line or separated by spaces. Not commas: listing addresses can hold them. */
const splitUrls = (text: string) => text.split(/\s+/).filter(Boolean);
/** A page on the site or one of its subdomains, over http(s). */
const isOnSite = (url: string, site: string) => {
  try {
    const u = new URL(url);
    const domain = site.toLowerCase().replace(/^www\./, "");
    return /^https?:$/.test(u.protocol) && (u.hostname === domain || u.hostname.endsWith(`.${domain}`));
  } catch {
    return false;
  }
};
/** Only web, mail and phone links are made clickable. */
const SAFE_LINK = /^(https?:|mailto:|tel:)/i;

/** A step waiting on a person: the pages to open, what to do, and the answers as buttons. */
export function TaskCard({
  task,
  onOpenListing,
  showBrowser = true,
}: {
  task: Task;
  onOpenListing?: (id: string) => void;
  /** False where the page already shows the agent's browser, like the run's own page. */
  showBrowser?: boolean;
}) {
  const { personName, broker } = useNames();
  const [urls, setUrls] = useState("");
  const urlsId = useId();
  const done = useChange((vars: { decision: string; urls?: string[] }) =>
    api(`/tasks/${task.id}/done`, { method: "POST", body: vars }),
  );
  const { errorId, invalid } = useFieldError(done.error);
  const b = broker(task.brokerSlug);
  const guide = task.guide;
  const takesUrls = Boolean(guide?.takesListingUrls);
  return (
    <article
      aria-labelledby={`task-${task.id}`}
      className="flex flex-col gap-2 rounded-xl border bg-card p-4 shadow-sm"
    >
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge className="border-lane-needs text-lane-needs">{TASK_KIND_LABEL[task.kind]}</Badge>
        <span id={`task-${task.id}`} className="font-medium">
          {personName(task.personId)}
          {b ? <span className="sr-only">, {b.domain}</span> : null}
        </span>
        {b ? <span className="text-muted-foreground">{b.domain}</span> : null}
        <span className="ml-auto text-xs text-muted-foreground">{shortDate(task.createdAt)}</span>
      </div>
      {task.notes ? <p className="text-sm">{task.notes}</p> : null}
      {task.blockedBy ? (
        <p className="flex items-center gap-1.5 text-sm">
          <ShieldAlert aria-hidden className="size-4 shrink-0 text-lane-needs" />
          <span>
            <span className="font-medium">Stopped by {task.blockedBy.who}:</span> {task.blockedBy.what}
          </span>
        </p>
      ) : null}
      {task.captcha?.hasPicture && !task.doneAt ? (
        <figure className="flex flex-col gap-1">
          <img
            src={`/api/tasks/${task.id}/captcha-picture`}
            alt={`The first CAPTCHA the agent tried: ${task.captcha.prompt}`}
            className="max-h-72 self-start rounded-md border"
            loading="lazy"
          />
          <figcaption className="text-xs text-muted-foreground">
            The first puzzle. It has expired; the site will show you a new one.
          </figcaption>
        </figure>
      ) : null}
      {task.ladder ? <BlockLadder steps={task.ladder} /> : null}
      {task.doneAt ? (
        <p className="text-sm text-muted-foreground">
          {task.decision === "moot"
            ? `Closed on its own on ${shortDate(task.doneAt)}. ${task.closedWhy ?? "It wasn't needed any more."}`
            : task.decision === "retried"
              ? `The agent tried again with a newer way past the block on ${shortDate(task.doneAt)}. If you had already done it by hand, nothing more is needed.`
              : task.decision === "connection_ok"
                ? `A site let the agent in again on ${shortDate(task.doneAt)}, so agents carried on.`
                : task.decision === "resumed_by_person"
                  ? `You chose to run anyway on ${shortDate(task.doneAt)}. If sites keep blocking, agents pause again and you'll get a new notice.`
                  : task.decision === "emailed"
                    ? `The app emailed the site's privacy address instead on ${shortDate(task.doneAt)}.`
                    : task.decision === "parent"
                      ? `The opt-out went through this site's parent company on ${shortDate(task.doneAt)}, so this wasn't needed.`
                      : task.decision === "parent_refused"
                        ? `This site's opt-outs go through its parent company, which refused it on ${shortDate(task.doneAt)}. The listing is marked failed.`
                        : `Answered ${task.decision ? humanize(task.decision).toLowerCase() : "done"} on ${shortDate(task.doneAt)}.`}
        </p>
      ) : (
        <>
          {guide?.links.length ? (
            <div className="flex flex-wrap gap-2">
              {guide.links
                .filter((l) => SAFE_LINK.test(l.url))
                .map((l) => (
                  <Button key={l.url} asChild size="sm" variant="outline">
                    <a href={l.url} target="_blank" rel="noopener noreferrer">
                      {l.label}
                      <ExternalLink aria-hidden />
                    </a>
                  </Button>
                ))}
            </div>
          ) : null}
          {task.ladder && b ? (
            <AgentBrowser
              taskId={task.id}
              site={b.domain}
              onAddUrl={
                takesUrls
                  ? (u) =>
                      setUrls((prev) =>
                        splitUrls(prev).includes(u) ? prev : [prev.trim(), u].filter(Boolean).join("\n"),
                      )
                  : undefined
              }
            />
          ) : null}
          {task.kind === "take_over" && task.runId ? <RunTakeOver run={task.runId} show={showBrowser} /> : null}
          {guide?.steps.length ? (
            <ol className="ml-5 list-decimal text-sm text-muted-foreground">
              {guide.steps.map((s, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: steps are fixed text and can repeat
                <li key={i}>{s}</li>
              ))}
            </ol>
          ) : null}
          {takesUrls ? (
            <form
              className="flex flex-col gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                done.mutate({ decision: "found", urls: splitUrls(urls) });
              }}
            >
              <Label htmlFor={urlsId}>Listings that are this person, one address per line</Label>
              <Textarea
                id={urlsId}
                {...invalid("urls")}
                value={urls}
                onChange={(e) => setUrls(e.target.value)}
                placeholder={b ? `https://${b.domain}/...` : "https://..."}
                autoComplete="off"
                spellCheck={false}
              />
              <div>
                <Button type="submit" size="sm" disabled={done.isPending || !splitUrls(urls).length}>
                  Save listings
                </Button>
              </div>
            </form>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {task.decisions
              .filter((d) => !(takesUrls && d === "found"))
              .map((d, i) => (
                <Button
                  key={d}
                  size="sm"
                  variant={i === 0 && !takesUrls ? "default" : "outline"}
                  disabled={done.isPending}
                  onClick={() => done.mutate({ decision: d })}
                >
                  {task.kind === "take_over" && d === "done" ? "Done, carry on" : (DECISION_LABEL[d] ?? humanize(d))}
                </Button>
              ))}
            {task.kind === "new_broker" && task.brokerSlug ? (
              <Button asChild size="sm" variant="ghost">
                <Link to="/catalog" search={{ site: task.brokerSlug }}>
                  Write it myself
                </Link>
              </Button>
            ) : null}
            <EmailThreadLink personId={task.personId} broker={task.brokerSlug} />
            {task.listingId && onOpenListing ? (
              <Button size="sm" variant="ghost" onClick={() => onOpenListing(task.listingId!)}>
                Listing details
              </Button>
            ) : null}
          </div>
        </>
      )}
      <FormError id={errorId} error={done.error} />
    </article>
  );
}

/** The waiting run's browser, right in the card, and a link to the run. */
function RunTakeOver({ run, show }: { run: string; show: boolean }) {
  const live = useLiveBrowsers(show);
  const b = live.data?.find((x) => x.kind === "run" && x.run === run);
  return (
    <div className="flex flex-col gap-2">
      {show && b ? <LiveBrowser id={b.id} label="The agent's browser, waiting for you" /> : null}
      {show && live.data && !b ? (
        <p className="text-sm text-muted-foreground">The agent's browser has closed; the run may have ended.</p>
      ) : null}
      {show ? (
        <div>
          <Button asChild size="sm" variant="ghost">
            <Link to="/runs/$runId" params={{ runId: run }}>
              Open the run
            </Link>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Opens the agent's own browser on this site, in the card: the person passes
 * the bot check there, and the cookie stays for the agent's later runs.
 */
function AgentBrowser({
  taskId,
  site,
  onAddUrl,
}: {
  taskId: string;
  site: string;
  /** Puts the page showing in the browser into the card's listing addresses. */
  onAddUrl?: (url: string) => void;
}) {
  const [url, setUrl] = useState("");
  const onSite = isOnSite(url, site);
  const live = useLiveBrowsers();
  const mine = live.data?.find((b) => b.kind === "person" && b.task === taskId);
  // Someone else's search of this site has the browser: one at a time.
  const other = live.data?.find((b) => b.kind === "person" && b.task !== taskId);
  const running = live.data?.find((b) => b.kind === "run");
  const open = useChange(() => api<{ id: string }>("/live/open", { method: "POST", body: { task: taskId } }));
  const close = useChange((id: string) => api(`/live/${encodeURIComponent(id)}/close`, { method: "POST" }));
  if (mine) {
    return (
      <div className="flex flex-col gap-2">
        <LiveBrowser id={mine.id} label={`The agent's browser on ${site}`} onUrl={setUrl} />
        <p className="text-sm text-muted-foreground">
          Pass the check or search here as you would in your own browser. When you're done, close it: the agent keeps
          the site's cookie and tries this site again on its next run, which starts now if it runs on its own.
        </p>
        <div>
          {onAddUrl ? (
            <Button
              size="sm"
              variant="outline"
              className="mr-2"
              disabled={!onSite}
              title={onSite ? undefined : `Open a page on ${site} first`}
              onClick={() => onAddUrl(url)}
            >
              <ListPlus aria-hidden /> Add this page to the listings
            </Button>
          ) : null}
          <Button size="sm" onClick={() => close.mutate(mine.id)} disabled={close.isPending}>
            Done, close the browser
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      <div>
        <Button
          size="sm"
          variant="outline"
          onClick={() => open.mutate(undefined)}
          disabled={open.isPending || Boolean(running)}
        >
          <MonitorPlay aria-hidden /> {open.isPending ? "Opening…" : "Open in the agent's browser"}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {running
          ? "A run is using the agent's browser now; watch it on the Runs page."
          : other
            ? `The agent's browser is open on another card${other.site ? ` (${other.site})` : ""}; opening it here closes that one.`
            : "Pass the check once in the agent's own browser, and its later runs get through."}
      </p>
      <FormError error={open.error} />
    </div>
  );
}
