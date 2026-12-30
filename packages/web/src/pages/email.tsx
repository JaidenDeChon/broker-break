import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import {
  ArrowLeft,
  CircleAlert,
  Eye,
  EyeOff,
  Inbox,
  Mail,
  MailCheck,
  MailOpen,
  MailX,
  RefreshCw,
  Reply,
  Send,
  ShieldCheck,
  ShieldQuestion,
  Zap,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Loading, Page } from "../components/page";
import { PersonFilter, usePersonFilter } from "../components/person-filter";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { FormError, Label, Textarea, useFieldError } from "../components/ui/form";
import { Segmented } from "../components/ui/segmented";
import { api, type MailPage, type MailThread, type MailThreadSummary, useApi, useChange, useReveal } from "../lib/api";
import { ACTION_LABEL, MEANING_LABEL } from "../lib/autopilot";
import { threadKey } from "../lib/mail";
import { providerName } from "../lib/mail-providers";
import { useNames } from "../lib/people";
import { cn, dateTime, shortDate } from "../lib/utils";

/** ?thread=<person id>:<site> opens a thread; ?person= filters the list, as on other pages. */
export type EmailSearch = { person?: string; thread?: string; show?: "unread" };
const parseThread = (key: string | undefined) => {
  const [personId, broker] = key?.split(":") ?? [];
  return personId && broker ? { personId, broker } : undefined;
};

const threadPath = (personId: string, broker: string) =>
  `/mail/threads/${encodeURIComponent(personId)}/${encodeURIComponent(broker)}`;

/** Shown in full, the list and thread are fetched once (each read is logged): after a change, fetch them again. */
function useRefreshRevealed() {
  const client = useQueryClient();
  return () =>
    client.resetQueries({ queryKey: ["reveal"], predicate: (q) => String(q.queryKey[1]).startsWith("/mail") });
}

/** "12:28" today, "Dec 9" before. */
function when(iso: string) {
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : shortDate(iso);
}

/** "5 min ago", for when an inbox was last checked. */
function ago(iso: string) {
  const min = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 48 * 60) return `${Math.round(min / 60)} h ago`;
  return shortDate(iso);
}

/** A round initial, like a mail program's avatar. The site gets the brand color, the person a neutral one. */
function Avatar({ name, site }: { name: string; site: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-9 shrink-0 items-center justify-center rounded-full text-sm font-semibold",
        site ? "bg-primary-soft text-primary" : "bg-muted text-foreground",
      )}
    >
      {name.trim().charAt(0).toUpperCase() || "?"}
    </span>
  );
}

/* Each person's inbox ------------------------------------------------------- */

/** What a check says about the spam folder, after "Checked 2 hours ago". */
const SPAM_TEXT = {
  read: ", spam folder too",
  missing: ". It has no spam folder to read",
  failed: ". The spam folder wouldn't open",
};

function InboxStrip({ data }: { data: MailPage }) {
  const { personName } = useNames();
  const refreshRevealed = useRefreshRevealed();
  const check = useChange((person: string | undefined) =>
    api<{ checked: number; kept: number; failed: string[] }>("/mail/check", { method: "POST", body: { person } }),
  );
  if (data.mailboxes.length === 0) {
    return (
      <p className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">
        Add a person first, then connect their opt-out inbox on their page.
      </p>
    );
  }
  return (
    <section aria-label="Connected inboxes" className="flex flex-col gap-2">
      <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {data.mailboxes.map((m) => {
          const failed = Boolean(m.problem);
          return (
            <li key={m.personId} className="flex items-center gap-3 rounded-xl border bg-card p-3 shadow-xs">
              <span
                aria-hidden
                className={cn(
                  "flex size-10 shrink-0 items-center justify-center rounded-lg",
                  !m.connected
                    ? "bg-muted text-muted-foreground"
                    : failed
                      ? "bg-destructive/10 text-destructive"
                      : "bg-lane-removed/15 text-lane-removed",
                )}
              >
                {!m.connected ? <MailX /> : failed ? <CircleAlert /> : <MailCheck />}
              </span>
              <div className="flex min-w-0 flex-1 flex-col text-sm">
                <span className="font-medium">{personName(m.personId)}</span>
                {m.connected ? (
                  <>
                    <span className="truncate text-muted-foreground">
                      {providerName(m.host ?? "")} · {m.sending ? "reads and sends" : "reads only"}
                    </span>
                    <span className={cn("text-xs", failed ? "text-destructive" : "text-muted-foreground")}>
                      {m.problem
                        ? m.problem.message
                        : m.lastCheck
                          ? `Checked ${ago(m.lastCheck.at)}${m.lastCheck.spam ? SPAM_TEXT[m.lastCheck.spam] : ""}`
                          : "Not checked yet"}
                    </span>
                  </>
                ) : (
                  <span className="text-muted-foreground">No inbox connected</span>
                )}
              </div>
              {m.connected ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={check.isPending}
                  onClick={() => check.mutate(m.personId, { onSuccess: () => void refreshRevealed() })}
                  aria-label={`Check ${personName(m.personId)}'s inbox now`}
                >
                  <RefreshCw
                    aria-hidden
                    className={cn(
                      check.isPending && check.variables === m.personId && "animate-spin motion-reduce:animate-none",
                    )}
                  />
                  Check
                </Button>
              ) : (
                <Button asChild size="sm" variant="outline">
                  <Link to="/people/$personId" params={{ personId: m.personId }} hash="inbox">
                    Connect
                  </Link>
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      <FormError error={check.error} />
      {check.data ? (
        <p className="text-sm text-muted-foreground" aria-live="polite">
          {check.data.failed.length
            ? "Couldn't open that inbox. The reason is on its card."
            : check.data.kept
              ? `${check.data.kept} new ${check.data.kept === 1 ? "email" : "emails"} from sites.`
              : "No new email from sites."}
        </p>
      ) : null}
    </section>
  );
}

/* The thread list ----------------------------------------------------------- */

function ThreadItem({ t, selected }: { t: MailThreadSummary; selected: boolean }) {
  const { personName } = useNames();
  const unread = t.unread > 0;
  return (
    <li>
      <Link
        to="/email"
        search={(prev: EmailSearch) => ({ ...prev, thread: threadKey(t.personId, t.broker) })}
        aria-current={selected ? "true" : undefined}
        className={cn(
          "flex flex-col gap-0.5 border-b border-l-2 border-l-transparent px-4 py-3 text-sm transition-colors hover:bg-muted/60",
          selected && "border-l-primary bg-primary-soft hover:bg-primary-soft",
        )}
      >
        <span className="flex items-center gap-2">
          <span className={cn("truncate", unread ? "font-semibold" : "font-medium")}>{t.brokerName}</span>
          {unread ? (
            <span className="size-2 shrink-0 rounded-full bg-primary">
              <span className="sr-only">{t.unread} unread</span>
            </span>
          ) : null}
          <span className={cn("ml-auto shrink-0 text-xs", unread ? "font-semibold" : "text-muted-foreground")}>
            {when(t.at)}
          </span>
        </span>
        <span className={cn("truncate", unread && "font-medium")}>{t.subject || "(no subject)"}</span>
        <span className="truncate text-muted-foreground">{t.snippet}</span>
        <span className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <Badge>{personName(t.personId)}</Badge>
          {t.lastFrom === "received" ? (
            <Badge className="border-primary/40 text-primary">
              <Reply aria-hidden className="size-3" /> Site replied
            </Badge>
          ) : (
            <Badge>
              <Send aria-hidden className="size-3" /> Sent
            </Badge>
          )}
          <span>
            {t.count} {t.count === 1 ? "email" : "emails"}
          </span>
        </span>
      </Link>
    </li>
  );
}

/* One thread ---------------------------------------------------------------- */

/** A link with a blanked value in it ("[name]") goes somewhere else: shown, but not clickable. */
const BLANKED = /\[[a-z ]+\]/i;

/** https links in a site's own signed email are clickable; anything else stays plain text. */
function Body({ text, links }: { text: string; links: boolean }) {
  if (!links) return <>{text}</>;
  const parts = text.split(/(https:\/\/[^\s<>"')\]]+)/g);
  return (
    <>
      {parts.map((p, i) =>
        i % 2 && !BLANKED.test(p) ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: pieces of fixed text
          <a key={i} href={p} target="_blank" rel="noopener noreferrer" className="break-all text-primary underline">
            {p}
          </a>
        ) : (
          p
        ),
      )}
    </>
  );
}

function MessageView({ m, site, person }: { m: MailThread["messages"][number]; site: string; person: string }) {
  const fromSite = m.direction === "received";
  const name = fromSite ? site : person;
  return (
    <article className="flex flex-col gap-3 rounded-xl border bg-card p-4 shadow-xs">
      <header className="flex items-start gap-3">
        <Avatar name={name} site={fromSite} />
        <div className="flex min-w-0 flex-1 flex-col text-sm">
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">{fromSite ? site : `${person} (sent by Broker Break)`}</span>
            {fromSite ? (
              m.signed ? (
                <Badge className="border-lane-removed/50 text-lane-removed">
                  <ShieldCheck aria-hidden className="size-3" /> From {site}
                </Badge>
              ) : (
                <Badge className="border-lane-needs/50 text-lane-needs">
                  <ShieldQuestion aria-hidden className="size-3" /> Sender not verified
                </Badge>
              )
            ) : null}
          </span>
          <span className="truncate text-muted-foreground">{m.from}</span>
          <span className="truncate text-xs text-muted-foreground">To {m.to}</span>
        </div>
        <time dateTime={m.at} className="shrink-0 text-xs text-muted-foreground">
          {dateTime(m.at)}
        </time>
      </header>
      <h3 className="font-medium">{m.subject || "(no subject)"}</h3>
      <div className="whitespace-pre-wrap break-words text-sm leading-relaxed">
        <Body text={m.body} links={fromSite && m.signed} />
      </div>
      {m.meaning ? (
        <p className="flex flex-wrap items-center gap-x-2 rounded-md bg-primary-soft p-2 text-sm">
          <Zap aria-hidden className="size-4 text-primary" />
          <span className="font-medium">{MEANING_LABEL[m.meaning]}</span>
          {m.action ? <span className="text-muted-foreground">{ACTION_LABEL[m.action]}</span> : null}
        </p>
      ) : null}
      {fromSite && !m.signed ? (
        <p className="rounded-md bg-muted/60 p-2 text-xs text-muted-foreground">
          This came from the site's address but its signature couldn't be checked, so its links aren't clickable. Don't
          open them unless you expected this email.
        </p>
      ) : null}
    </article>
  );
}

function ReplyBox({ t }: { t: MailThread }) {
  const { personName } = useNames();
  const id = useId();
  const [text, setText] = useState("");
  const refreshRevealed = useRefreshRevealed();
  const [sentTo, setSentTo] = useState<string | null>(null);
  const send = useChange(() => api(`${threadPath(t.personId, t.broker)}/reply`, { method: "POST", body: { text } }));
  const { errorId, invalid } = useFieldError(send.error);
  if (!t.canReply) {
    return (
      <p className="flex flex-wrap items-center gap-2 rounded-xl border border-dashed p-4 text-sm text-muted-foreground">
        <Reply aria-hidden className="size-4" />
        To answer {t.brokerName} from here, turn on sending for {personName(t.personId)}'s inbox.
        <Button asChild size="sm" variant="outline">
          <Link to="/people/$personId" params={{ personId: t.personId }} hash="inbox">
            Turn on sending
          </Link>
        </Button>
      </p>
    );
  }
  return (
    <form
      className="flex flex-col gap-2 rounded-xl border bg-card p-3 shadow-xs"
      onSubmit={(e) => {
        e.preventDefault();
        send.mutate(undefined, {
          onSuccess: () => {
            setText("");
            setSentTo(t.replyTo);
            void refreshRevealed();
          },
        });
      }}
    >
      <Label htmlFor={id} className="flex items-center gap-2 text-muted-foreground">
        <Reply aria-hidden className="size-4" /> Reply to {t.brokerName}
        {t.replyTo ? <span className="font-normal">({t.replyTo})</span> : null}
      </Label>
      <Textarea
        id={id}
        {...invalid("text")}
        rows={4}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setSentTo(null);
        }}
        placeholder="Write your reply…"
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={send.isPending || !text.trim()}>
          <Send aria-hidden /> {send.isPending ? "Sending…" : "Send"}
        </Button>
        <span className="text-xs text-muted-foreground">
          Goes from {personName(t.personId)}'s opt-out inbox. Only write what the site needs.
        </span>
      </div>
      {sentTo ? (
        <p className="flex items-center gap-1.5 text-sm text-lane-removed" aria-live="polite">
          <MailCheck aria-hidden className="size-4" /> Sent to {sentTo}.
        </p>
      ) : null}
      <FormError id={errorId} error={send.error} />
    </form>
  );
}

function ThreadView({ personId, broker, reveal }: { personId: string; broker: string; reveal: boolean }) {
  const { personName } = useNames();
  const navigate = useNavigate();
  const path = threadPath(personId, broker);
  // Blanked, it refreshes like any page; shown in full, it's fetched once and logged (a reveal).
  const plain = useApi<MailThread>(reveal ? null : path);
  const full = useReveal<MailThread>(reveal ? `${path}?reveal=1` : null);
  const thread = reveal ? full : plain;
  const unread = useChange(() => api(`${path}/unread`, { method: "POST" }));
  const { mutate: markRead } = useChange(() => api(`${path}/read`, { method: "POST" }));
  const scroller = useRef<HTMLDivElement>(null);
  const refreshRevealed = useRefreshRevealed();
  const t = thread.data;
  const count = t?.messages.length;
  // Newest at the bottom, like a chat: open at the end, and again when one arrives. Only this pane scrolls.
  useEffect(() => {
    if (count && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [count]);
  // Opened with something unread: marked read once (the list and the menu's count catch up), not on every refresh.
  const hasUnread = Boolean(t?.messages.some((m) => m.unread));
  const marked = useRef(false);
  useEffect(() => {
    if (hasUnread && !marked.current) {
      marked.current = true;
      markRead(undefined, { onSuccess: () => void refreshRevealed() });
    }
  }, [hasUnread, markRead, refreshRevealed]);
  const close = () => navigate({ to: "/email", search: (prev: EmailSearch) => ({ ...prev, thread: undefined }) });
  if (!t) {
    return (
      <div className="p-6">
        <Loading error={thread.error} />
      </div>
    );
  }
  const person = personName(t.personId);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-center gap-2 border-b px-4 py-3">
        <Button size="icon" variant="ghost" className="md:hidden" onClick={close} aria-label="Back to all emails">
          <ArrowLeft aria-hidden />
        </Button>
        <div className="flex min-w-0 flex-1 flex-col">
          <h2 className="truncate font-semibold">{t.brokerName}</h2>
          <p className="truncate text-xs text-muted-foreground">
            {person} · {t.domain} · {t.messages.length} {t.messages.length === 1 ? "email" : "emails"}
          </p>
        </div>
        <Button
          size="sm"
          variant="ghost"
          disabled={unread.isPending}
          onClick={() => unread.mutate(undefined, { onSuccess: close })}
        >
          <Mail aria-hidden /> Mark unread
        </Button>
        <Button asChild size="sm" variant="ghost">
          <Link to="/board" search={{ person: t.personId }}>
            Board
          </Link>
        </Button>
      </header>
      <div ref={scroller} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto bg-muted/30 p-4">
        {t.messages.map((m) => (
          <MessageView key={m.id} m={m} site={t.brokerName} person={person} />
        ))}
        <ReplyBox t={t} />
      </div>
    </div>
  );
}

function EmptyPane({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-sm text-muted-foreground">
      <span className="flex size-12 items-center justify-center rounded-full bg-muted [&_svg]:size-6">{icon}</span>
      {children}
    </div>
  );
}

/* The page ------------------------------------------------------------------- */

export function EmailPage() {
  const { thread, show } = useSearch({ strict: false }) as EmailSearch;
  const person = usePersonFilter();
  const navigate = useNavigate();
  const [reveal, setReveal] = useState(false);
  const query = `/mail${person ? `?person=${encodeURIComponent(person)}` : ""}`;
  const plain = useApi<MailPage>(reveal ? null : query);
  const full = useReveal<MailPage>(reveal ? `${query}${person ? "&" : "?"}reveal=1` : null);
  const data = (reveal ? full : plain).data;
  const error = (reveal ? full : plain).error;
  const threads = (data?.threads ?? []).filter((t) => show !== "unread" || t.unread > 0);
  const unreadCount = (data?.threads ?? []).reduce((n, t) => n + (t.unread ? 1 : 0), 0);
  const open = parseThread(thread);
  const noneConnected = data && !data.mailboxes.some((m) => m.connected);
  return (
    <Page
      title="Email"
      intro="Opt-out emails sent from each person's inbox, and what the sites wrote back. Only mail with broker sites is kept; the rest of the inbox is skipped."
      actions={
        <Button variant="outline" size="sm" aria-pressed={reveal} onClick={() => setReveal((r) => !r)}>
          {reveal ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
          {reveal ? "Hide details" : "Show details"}
        </Button>
      }
    >
      {!data ? (
        <Loading error={error} />
      ) : (
        <>
          <InboxStrip data={data} />
          <div className="grid h-[calc(100dvh-8rem)] min-h-[34rem] overflow-hidden rounded-xl border bg-card shadow-sm md:grid-cols-[minmax(18rem,24rem)_1fr]">
            <aside
              aria-label="Email threads"
              className={cn("flex min-h-0 flex-col border-r", open && "hidden md:flex")}
            >
              <div className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
                <Inbox aria-hidden className="size-4 text-muted-foreground" />
                <h2 className="font-semibold">Inbox</h2>
                <Badge className="border-primary/40 text-primary tabular-nums">{data.threads.length}</Badge>
                <Segmented
                  className="ml-auto"
                  label="Show"
                  value={show ?? "all"}
                  onChange={(v) =>
                    navigate({
                      to: "/email",
                      search: (prev: EmailSearch) => ({ ...prev, show: v === "unread" ? "unread" : undefined }),
                    })
                  }
                  options={[
                    { id: "all", label: "All" },
                    { id: "unread", label: unreadCount ? `Unread (${unreadCount})` : "Unread" },
                  ]}
                />
              </div>
              <div className="border-b px-4 py-2">
                <PersonFilter />
              </div>
              {threads.length === 0 ? (
                <EmptyPane icon={<MailOpen />}>
                  {show === "unread"
                    ? "Nothing unread."
                    : noneConnected
                      ? "No inbox is connected yet. Connect one above and the sites' emails show up here."
                      : "No emails with sites yet. Opt-out emails and the sites' answers show up here."}
                </EmptyPane>
              ) : (
                <ul className="min-h-0 flex-1 overflow-y-auto">
                  {threads.map((t) => (
                    <ThreadItem
                      key={`${t.personId}|${t.broker}`}
                      t={t}
                      selected={threadKey(t.personId, t.broker) === thread}
                    />
                  ))}
                </ul>
              )}
            </aside>
            <section aria-label="Email thread" className={cn("flex min-h-0 flex-col", !open && "hidden md:flex")}>
              {open ? (
                <ThreadView key={`${open.personId}|${open.broker}|${reveal}`} {...open} reveal={reveal} />
              ) : (
                <EmptyPane icon={<Mail />}>Pick an email on the left to read it.</EmptyPane>
              )}
            </section>
          </div>
        </>
      )}
    </Page>
  );
}
