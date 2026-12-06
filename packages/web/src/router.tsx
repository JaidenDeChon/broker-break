import { createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { Shell } from "./components/shell";
import { ActivityPage } from "./pages/activity";
import { BoardPage } from "./pages/board";
import { CampaignPage } from "./pages/campaign";
import { FreezePage } from "./pages/freeze";
import { ListingsPage } from "./pages/listings";
import { MessagesPage } from "./pages/messages";
import { OverviewPage } from "./pages/overview";
import { ReportPage } from "./pages/report";
import { SettingsPage } from "./pages/settings";

/** Pages that open a listing's drawer take ?listing=<id>, so a drawer can be linked to. */
export type DrawerSearch = { listing?: string; person?: string };
/** Ids are a prefix and letters or digits (lst_…, per_…); anything else in the URL is ignored. */
const idOf = (v: unknown, prefix: string) =>
  typeof v === "string" && new RegExp(`^${prefix}_[a-z0-9]+$`).test(v) ? v : undefined;
const drawerSearch = (s: Record<string, unknown>): DrawerSearch => ({
  listing: idOf(s.listing, "lst"),
  person: idOf(s.person, "per"),
});

const root = createRootRoute({ component: Shell });
const page = <P extends string>(path: P, component: () => React.ReactNode) =>
  createRoute({ getParentRoute: () => root, path, component, validateSearch: drawerSearch });

export const routeTree = root.addChildren([
  page("/", OverviewPage),
  page("/board", BoardPage),
  page("/listings", ListingsPage),
  page("/messages", MessagesPage),
  page("/campaign", CampaignPage),
  page("/freeze", FreezePage),
  page("/report", ReportPage),
  page("/activity", ActivityPage),
  page("/settings", SettingsPage),
]);

export const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
