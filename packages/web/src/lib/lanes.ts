import type { ListingStatus } from "./api";

/**
 * The board's lanes. Every listing status but dismissed (a person said it
 * isn't them) lands in exactly one lane.
 */
export const LANES = [
  {
    id: "found",
    title: "Found",
    statuses: ["found", "pending_approval"],
    color: "text-lane-found border-lane-found",
    accent: "border-l-lane-found",
  },
  {
    id: "submitted",
    title: "Submitted",
    statuses: ["submitted", "awaiting_confirmation"],
    color: "text-lane-submitted border-lane-submitted",
    accent: "border-l-lane-submitted",
  },
  {
    id: "needs",
    title: "Needs you",
    statuses: ["needs_human"],
    color: "text-lane-needs border-lane-needs",
    accent: "border-l-lane-needs",
  },
  {
    id: "removed",
    title: "Removed",
    statuses: ["removed"],
    color: "text-lane-removed border-lane-removed",
    accent: "border-l-lane-removed",
  },
  {
    id: "reappeared",
    title: "Reappeared",
    statuses: ["reappeared"],
    color: "text-lane-reappeared border-lane-reappeared",
    accent: "border-l-lane-reappeared",
  },
  {
    id: "failed",
    title: "Failed",
    statuses: ["failed"],
    color: "text-lane-failed border-lane-failed",
    accent: "border-l-lane-failed",
  },
] as const satisfies readonly {
  id: string;
  title: string;
  statuses: readonly ListingStatus[];
  color: string;
  accent: string;
}[];

export type Lane = (typeof LANES)[number];

export const laneOf = (status: ListingStatus): Lane | undefined =>
  LANES.find((l) => (l.statuses as readonly ListingStatus[]).includes(status));

/** Words for each status, as a person would say them. */
export const STATUS_LABEL: Record<ListingStatus, string> = {
  found: "Found",
  pending_approval: "Waiting for your OK",
  submitted: "Opt-out sent",
  awaiting_confirmation: "Waiting on a confirmation email",
  removed: "Removed",
  reappeared: "Back again",
  needs_human: "Needs you",
  failed: "Failed",
  dismissed: "Not them",
};

/** Chart series colors, from the lane tokens in docs/brand.md's fixed order; an entity keeps its place. */
export const SERIES = ["found", "removed", "reappeared", "submitted", "needs", "failed"].map((l) => `var(--lane-${l})`);
