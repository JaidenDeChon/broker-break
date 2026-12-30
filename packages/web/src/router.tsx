import { createRootRoute, createRoute, createRouter, redirect } from "@tanstack/react-router";
import { Shell } from "./components/shell";
import { isSetupStep, type SetupStep } from "./lib/setup";
import { ActivityPage } from "./pages/activity";
import { BoardPage } from "./pages/board";
import { CatalogPage, type CatalogSearch } from "./pages/catalog";
import { EmailPage, type EmailSearch } from "./pages/email";
import { FreezePage } from "./pages/freeze";
import { ListingsPage } from "./pages/listings";
import { MessagesPage } from "./pages/messages";
import { OncePage } from "./pages/once";
import { OverviewPage } from "./pages/overview";
import { PeoplePage } from "./pages/people";
import { PersonPage } from "./pages/person";
import { ReportPage } from "./pages/report";
import { isOtherView, RequestsPage, type RequestsSearch } from "./pages/requests";
import { RunPage, RunsPage } from "./pages/runs";
import { SettingsPage } from "./pages/settings";

/**
 * Pages that open a listing's drawer take ?listing=<id>, so a drawer can be
 * linked to. Any page takes ?setup=<step> to open the setup wizard over it.
 */
export type DrawerSearch = { listing?: string; person?: string; setup?: SetupStep | "next" };
/** Ids are a prefix and letters or digits (lst_…, per_…); anything else in the URL is ignored. */
const idOf = (v: unknown, prefix: string) =>
  typeof v === "string" && new RegExp(`^${prefix}_[a-z0-9]+$`).test(v) ? v : undefined;
const drawerSearch = (s: Record<string, unknown>): DrawerSearch => ({
  listing: idOf(s.listing, "lst"),
  person: idOf(s.person, "per"),
  setup: isSetupStep(s.setup) || s.setup === "next" ? s.setup : undefined,
});

const root = createRootRoute({ component: Shell });
const page = <P extends string>(path: P, component: () => React.ReactNode) =>
  createRoute({ getParentRoute: () => root, path, component, validateSearch: drawerSearch });

export const routeTree = root.addChildren([
  page("/", OverviewPage),
  page("/board", BoardPage),
  page("/listings", ListingsPage),
  createRoute({
    getParentRoute: () => root,
    path: "/requests",
    component: RequestsPage,
    validateSearch: (s: Record<string, unknown>): RequestsSearch & DrawerSearch => ({
      ...drawerSearch(s),
      request: idOf(s.request, "cas"),
      show: isOtherView(s.show) ? s.show : undefined,
    }),
  }),
  page("/messages", MessagesPage),
  createRoute({
    getParentRoute: () => root,
    path: "/email",
    component: EmailPage,
    validateSearch: (s: Record<string, unknown>): EmailSearch & DrawerSearch => ({
      ...drawerSearch(s),
      thread: typeof s.thread === "string" && /^per_[a-z0-9]+:[a-z0-9-]+$/.test(s.thread) ? s.thread : undefined,
      show: s.show === "unread" ? "unread" : undefined,
    }),
  }),
  page("/people", PeoplePage),
  page("/people/$personId", PersonPage),
  // The page's old name, for bookmarks.
  createRoute({
    getParentRoute: () => root,
    path: "/campaign",
    beforeLoad: () => {
      throw redirect({ to: "/people", replace: true });
    },
  }),
  page("/freeze", FreezePage),
  page("/once", OncePage),
  page("/report", ReportPage),
  page("/runs", RunsPage),
  page("/runs/$runId", RunPage),
  page("/activity", ActivityPage),
  page("/settings", SettingsPage),
  createRoute({
    getParentRoute: () => root,
    path: "/catalog",
    component: CatalogPage,
    validateSearch: (s: Record<string, unknown>): CatalogSearch => ({
      site: typeof s.site === "string" && /^[a-z0-9-]+$/.test(s.site) ? s.site : undefined,
      // ?add=1 opens an empty form; ?add=<domain> starts from that domain. A bare 1 arrives as a number.
      add: typeof s.add === "string" || typeof s.add === "number" ? String(s.add) : undefined,
    }),
  }),
]);

export const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
