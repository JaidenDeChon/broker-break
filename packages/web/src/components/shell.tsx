import { Link, Outlet } from "@tanstack/react-router";
import {
  Activity,
  BookOpen,
  Columns3,
  FileText,
  Gauge,
  List,
  ListChecks,
  Mail,
  MessageSquare,
  Send,
  Settings,
  ShieldCheck,
  Users,
  Workflow,
} from "lucide-react";
import { useEffect, useRef } from "react";
import { type Status, type Task, useApi } from "../lib/api";
import { useMailThreads } from "../lib/mail";
import { client } from "../lib/query";
import { cn, dateTime } from "../lib/utils";
import { AgentNotice, HeaderSwitch, useAgentSwitch } from "./autopilot";
import { Wordmark } from "./brand";
import { SetupWizard } from "./setup-wizard";
import { UpdateFailedNotice } from "./updates";

const NAV = [
  { to: "/", label: "Overview", icon: Gauge },
  { to: "/board", label: "Board", icon: Columns3 },
  { to: "/listings", label: "Listings", icon: List },
  { to: "/requests", label: "Requests", icon: Send },
  { to: "/email", label: "Email", icon: Mail },
  { to: "/messages", label: "Messages", icon: MessageSquare },
  { to: "/people", label: "People and Campaigns", icon: Users },
  { to: "/freeze", label: "Credit freeze", icon: ShieldCheck },
  { to: "/once", label: "One-time steps", icon: ListChecks },
  { to: "/report", label: "Report", icon: FileText },
  { to: "/runs", label: "Runs", icon: Workflow },
  { to: "/activity", label: "Activity", icon: Activity },
  { to: "/catalog", label: "Broker catalog", icon: BookOpen },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

export function Shell() {
  const tasks = useApi<Task[]>("/tasks");
  const status = useApi<Status>("/status", { refetchInterval: 15_000 });
  const running = Boolean(status.data?.currentRun);
  useLiveRefresh(status.data?.lastChange);
  const waiting = tasks.data?.length ?? 0;
  const mail = useMailThreads();
  const agent = useAgentSwitch();
  return (
    <div className="flex min-h-screen flex-col">
      <a
        href="#main"
        className="sr-only print:hidden focus:not-sr-only focus:absolute focus:m-2 focus:rounded-md focus:bg-card focus:p-2"
      >
        Skip to content
      </a>
      <header className="sticky top-0 z-20 flex h-header shrink-0 items-center justify-between gap-4 border-b bg-card/90 px-4 backdrop-blur-md md:px-5 print:hidden">
        <Wordmark />
        <HeaderSwitch agent={agent} />
      </header>
      <div className="flex flex-1 flex-col md:flex-row">
        <nav
          aria-label="Main"
          className="flex shrink-0 print:hidden flex-col gap-1 border-b bg-card/70 p-3 backdrop-blur-md md:sticky md:top-header md:h-[calc(100dvh-var(--header-height))] md:w-60 md:border-r md:border-b-0 md:p-4"
        >
          <ul className="flex flex-wrap gap-1 md:flex-col">
            {NAV.map(({ to, label, icon: Icon }) => (
              <li key={to}>
                <Link
                  to={to}
                  activeOptions={{ exact: to === "/" }}
                  // The current page gets a tinted pill, bold text and a bar on its left edge, so it never rests on color alone.
                  className="relative flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground aria-[current=page]:bg-primary-soft aria-[current=page]:font-semibold aria-[current=page]:text-foreground aria-[current=page]:before:absolute aria-[current=page]:before:inset-y-2 aria-[current=page]:before:-left-1 aria-[current=page]:before:w-1 aria-[current=page]:before:rounded-full aria-[current=page]:before:bg-primary md:aria-[current=page]:before:-left-2"
                >
                  <Icon className="size-4" aria-hidden />
                  {label}
                  {to === "/runs" && running ? (
                    <span className="ml-auto flex items-center gap-1.5 text-xs font-medium text-primary">
                      <span className="relative flex size-2" aria-hidden>
                        <span className="absolute inset-0 animate-ping rounded-full bg-primary opacity-60 motion-reduce:hidden" />
                        <span className="relative size-2 rounded-full bg-primary" />
                      </span>
                      Live
                      <span className="sr-only">: a run is going</span>
                    </span>
                  ) : null}
                  {/* While it runs by itself it reads and answers the mail, so new mail isn't something to look at. */}
                  {to === "/email" && !agent.on && mail.unread > 0 ? (
                    <span className="ml-auto rounded-full bg-primary-soft px-2 text-xs font-semibold text-primary tabular-nums">
                      {mail.unread}
                      <span className="sr-only"> unread</span>
                    </span>
                  ) : null}
                  {to === "/" && waiting > 0 ? (
                    <span className="ml-auto rounded-full bg-primary px-2 text-xs font-semibold text-primary-foreground tabular-nums">
                      {waiting}
                      <span className="sr-only"> waiting on you</span>
                    </span>
                  ) : null}
                </Link>
              </li>
            ))}
          </ul>
          <SchedulerStatus lastTick={status.data?.schedulerLastTick} off={agent.state === "off"} />
        </nav>
        <main id="main" className="min-w-0 flex-1">
          <UpdateFailedNotice />
          <AgentNotice agent={agent} />
          <Outlet />
        </main>
      </div>
      <SetupWizard />
    </div>
  );
}

/** The scheduler runs hourly by default; two missed runs means something's wrong. */
const STALE_AFTER_MS = 2 * 60 * 60_000;

/** When the scheduler last ran, or that the Agent is off. The dot pulses only while it's keeping up, and the words say so either way. */
function SchedulerStatus({ lastTick, off }: { lastTick: string | null | undefined; off: boolean }) {
  const live = !off && Boolean(lastTick && Date.now() - Date.parse(lastTick) < STALE_AFTER_MS);
  return (
    <p className="mt-auto hidden items-center gap-2 rounded-lg border bg-card px-3 py-2 text-xs text-muted-foreground shadow-xs md:flex">
      <span className="relative flex size-2 shrink-0" aria-hidden>
        {live ? (
          <span className="absolute inset-0 animate-ping rounded-full bg-lane-removed opacity-60 motion-reduce:hidden" />
        ) : null}
        <span
          className={cn(
            "relative size-2 rounded-full",
            live ? "bg-lane-removed" : off ? "bg-muted-foreground" : "bg-lane-needs",
          )}
        />
      </span>
      <span>
        {off ? "Agent is off" : live ? "Running" : lastTick ? "Behind" : "Not run yet"}
        <span className="block">{off ? "Nothing is searched or sent" : `Last check: ${dateTime(lastTick)}`}</span>
      </span>
    </p>
  );
}

/**
 * When a run (or the scheduler) changes listings, tasks or opt-outs, every page
 * open on screen refreshes by itself: cards move lanes, tasks close, counts update.
 * Revealed personal details aren't refetched (they live under another key).
 */
function useLiveRefresh(lastChange: string | null | undefined) {
  const seen = useRef(lastChange);
  useEffect(() => {
    if (lastChange === undefined) return;
    if (seen.current !== undefined && seen.current !== lastChange) {
      void client.invalidateQueries({ queryKey: ["api"], predicate: (q) => q.queryKey[1] !== "/status" });
    }
    seen.current = lastChange;
  }, [lastChange]);
}
