import { Link, Outlet } from "@tanstack/react-router";
import { Activity, Columns3, Gauge, List, MessageSquare, Settings, SlidersHorizontal } from "lucide-react";
import { type Status, type Task, useApi } from "../lib/api";
import { dateTime } from "../lib/utils";

const NAV = [
  { to: "/", label: "Overview", icon: Gauge },
  { to: "/board", label: "Board", icon: Columns3 },
  { to: "/listings", label: "Listings", icon: List },
  { to: "/messages", label: "Messages", icon: MessageSquare },
  { to: "/campaign", label: "Campaign", icon: SlidersHorizontal },
  { to: "/activity", label: "Activity", icon: Activity },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

export function Shell() {
  const tasks = useApi<Task[]>("/tasks");
  const status = useApi<Status>("/status", { refetchInterval: 60_000 });
  const waiting = tasks.data?.length ?? 0;
  return (
    <div className="flex min-h-screen flex-col md:flex-row">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:m-2 focus:rounded-md focus:bg-card focus:p-2"
      >
        Skip to content
      </a>
      <nav
        aria-label="Main"
        className="flex shrink-0 flex-col gap-1 border-b bg-card p-3 md:w-56 md:border-r md:border-b-0"
      >
        <p className="px-2 pb-3 text-lg font-semibold">Broker Break</p>
        <ul className="flex flex-wrap gap-1 md:flex-col">
          {NAV.map(({ to, label, icon: Icon }) => (
            <li key={to}>
              <Link
                to={to}
                activeOptions={{ exact: to === "/" }}
                className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted aria-[current=page]:bg-muted aria-[current=page]:font-semibold aria-[current=page]:underline aria-[current=page]:underline-offset-4"
              >
                <Icon className="size-4" aria-hidden />
                {label}
                {to === "/" && waiting > 0 ? (
                  <span className="ml-auto rounded-sm bg-primary px-1.5 text-xs text-primary-foreground">
                    {waiting}
                    <span className="sr-only"> waiting on you</span>
                  </span>
                ) : null}
              </Link>
            </li>
          ))}
        </ul>
        <p className="mt-auto hidden px-2 pt-4 text-xs text-muted-foreground md:block">
          Last check: {dateTime(status.data?.schedulerLastTick)}
        </p>
      </nav>
      <main id="main" className="min-w-0 flex-1">
        <Outlet />
      </main>
    </div>
  );
}
