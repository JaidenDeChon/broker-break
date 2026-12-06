import type { ListingStatus } from "./db/schema";
import { PdError } from "./errors";

/**
 * How a listing moves: found → (pending_approval, when the site wants an ID)
 * → submitted or awaiting_confirmation → removed. A recheck that still finds
 * it sends it back to found to be filed again. A removed listing found again
 * becomes reappeared and starts over. A listing a person says isn't them is
 * dismissed. Any open step can end in needs_human or failed, and a person can
 * send needs_human or failed back into the loop.
 */
const OPEN: ListingStatus[] = ["found", "pending_approval", "submitted", "awaiting_confirmation", "reappeared"];

/** Listings still on the web: every status but removed and dismissed, including the stuck ones. */
export const EXPOSED: readonly ListingStatus[] = [...OPEN, "needs_human", "failed"];

const NEXT: Record<ListingStatus, readonly ListingStatus[]> = {
  found: ["pending_approval", "submitted", "awaiting_confirmation"],
  pending_approval: ["submitted", "awaiting_confirmation"],
  submitted: ["awaiting_confirmation", "removed", "found"],
  awaiting_confirmation: ["submitted", "removed", "found"],
  removed: ["reappeared"],
  reappeared: ["pending_approval", "submitted", "awaiting_confirmation"],
  needs_human: ["found", "pending_approval", "submitted", "awaiting_confirmation", "dismissed", "failed"],
  failed: ["found", "submitted"],
  dismissed: [],
};

export function allowedTransitions(from: ListingStatus): ListingStatus[] {
  const extra: ListingStatus[] = OPEN.includes(from) ? ["needs_human", "failed"] : [];
  return [...NEXT[from], ...extra];
}

export function canTransition(from: ListingStatus, to: ListingStatus): boolean {
  return allowedTransitions(from).includes(to);
}

export function assertTransition(from: ListingStatus, to: ListingStatus): void {
  if (!canTransition(from, to)) {
    throw new PdError("invalid_transition", `A listing can't move from ${from} to ${to}.`, {
      from,
      to,
      allowed: allowedTransitions(from),
    });
  }
}
