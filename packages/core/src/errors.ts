/** An error meant for the person or agent running the CLI, with a stable code. */
export class PdError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PdError";
  }
}

/**
 * Runs `fn`, and names `field` on any PdError it throws that doesn't name
 * one yet, so a form can mark the control the error is about. Fields are the
 * request body's keys, like "host", or "identifiers.2" for a list item.
 */
export function forField<T>(field: string, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof PdError && typeof e.details?.field !== "string") {
      const named = new PdError(e.code, e.message, { ...e.details, field });
      named.stack = e.stack;
      throw named;
    }
    throw e;
  }
}
