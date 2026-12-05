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
