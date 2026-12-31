/**
 * How long an agent run, and the browser it opened, may go on. A run ends by
 * itself in minutes; these are for one that can't: its AI or a page stopped
 * answering, or the run itself is gone. Each ends the run and closes its
 * browser, and the Runs page says why.
 */

export const MINUTE_MS = 60_000;

/** The longest a run may take. What's left goes in the next one. */
export const RUN_LIMIT_MINUTES = 60;
/** A run in which nothing happened for this long is stuck, and is ended. */
export const RUN_STUCK_MINUTES = 10;
/**
 * How long one step may take before the agent is told it failed and goes on.
 * browser: longer than a slow page needs to load. other: longer than one wait
 * for a person, who is asked again (waitForHandoff).
 */
export const STEP_LIMIT_MINUTES = { browser: 2, other: 5 } as const;
/** Chrome on the person's computer may stay open this much longer than a run, for one the run couldn't close. */
export const HOST_BROWSER_SPARE_MINUTES = 5;
/** Chrome on the person's computer closes when the run that opened it hasn't been heard from for this long. */
export const HOST_BROWSER_LEASE_MINUTES = 2;
