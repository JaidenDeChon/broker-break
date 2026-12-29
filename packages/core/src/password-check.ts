import { createHash } from "node:crypto";
import { PdError } from "./errors";

/**
 * Whether a password is in a known leak, from Have I Been Pwned's Pwned
 * Passwords. Only the first five characters of the password's SHA-1 go out.
 * The service answers with every fingerprint that starts with them, padded so
 * even the answer's size says nothing, and the match is made here. The
 * password is never stored, logged or put in an error.
 *
 * Adapted from f-ck_data_brokers (MIT), see THIRD_PARTY_NOTICES.md.
 */

const RANGE_API = "https://api.pwnedpasswords.com/range/";
const PREFIX_LENGTH = 5;
const REQUEST_TIMEOUT_MS = 15_000;
/** One line of the answer: the rest of a fingerprint, and how often it was seen. */
const LINE = /^([0-9A-F]{35}):(\d+)$/;

/** How many times this exact password was seen in known leaks; 0 for never. Padding lines count 0 too. */
export async function passwordLeaks(password: string, doFetch: typeof fetch = fetch): Promise<number> {
  if (!password) throw new PdError("password_required", "Type a password to check.", { field: "password" });
  // SHA-1 is the service's lookup format, not how a password is kept.
  const fingerprint = createHash("sha1").update(password, "utf8").digest("hex").toUpperCase();
  const res = await doFetch(`${RANGE_API}${fingerprint.slice(0, PREFIX_LENGTH)}`, {
    headers: { "add-padding": "true", "user-agent": "broker-break" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch(() => null);
  if (!res?.ok) {
    throw new PdError("password_check_failed", "Couldn't reach Have I Been Pwned, so nothing was checked. Try again.");
  }
  const body = await res.text().catch(() => "");
  const lines = body
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => LINE.exec(l));
  // Anything else, like a Wi-Fi sign-in page, mustn't read as "never leaked".
  if (!lines.length || lines.includes(null)) {
    throw new PdError(
      "password_check_failed",
      "Have I Been Pwned sent an answer that isn't its list, so nothing was checked. Try again.",
    );
  }
  const rest = fingerprint.slice(PREFIX_LENGTH);
  return Number(lines.find((m) => m?.[1] === rest)?.[2] ?? 0);
}
