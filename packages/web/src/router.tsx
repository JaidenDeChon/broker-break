import { createRootRoute, createRoute, createRouter, redirect } from "@tanstack/react-router";
import { Shell } from "./components/shell";
import { isSetupStep, type SetupStep } from "./lib/setup";
import { ActivityPage } from "./pages/activity";
import { BoardPage } from "./pages/board";
import { FreezePage } from "./pages/freeze";
import { ListingsPage } from "./pages/listings";
import { MessagesPage } from "./pages/messages";
import { OverviewPage } from "./pages/overview";
import { PeoplePage } from "./pages/people";
import { PersonPage } from "./pages/person";
import { ReportPage } from "./pages/report";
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
  page("/messages", MessagesPage),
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
  page("/report", ReportPage),
  page("/runs", RunsPage),
  page("/runs/$runId", RunPage),
  page("/activity", ActivityPage),
  page("/settings", SettingsPage),
]);

export const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
