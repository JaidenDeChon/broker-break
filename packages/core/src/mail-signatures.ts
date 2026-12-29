/**
 * Who signed an email, from the Authentication-Results header the receiving
 * mail server adds (RFC 8601). Parts of that header repeat what the sender
 * wrote, in quotes or in comments, so it's read piece by piece: only a result
 * the server itself states counts, never words inside a quote or a comment.
 */

const HEADER_NAME = /^\s*authentication-results\s*:/i;
const DKIM_PASS = /^\s*dkim(?:\s*\/\s*\d+)?\s*=\s*pass(?=\s|$)/i;
const SIGNING_DOMAIN = /\sheader\.d\s*=\s*(\S+)/i;
const SIGNING_IDENTITY = /\sheader\.i\s*=\s*(\S+)/i;
const DOMAIN = /^[a-z0-9.-]+$/;
/** What a quoted value is replaced with: nothing in it is the server's own word. */
const QUOTED = '""';

/**
 * The header's results, without comments and with quoted values emptied.
 * Mail servers differ on whether a quote inside a comment hides a bracket, so
 * the caller says which way to read it. A quote or comment that never ends
 * makes the whole header unreadable: no results.
 */
function results(value: string, quotesInComments: boolean): string[] {
  const out = [""];
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    const plain = depth === 0 && !quoted;
    if (ch === "\\" && !plain) i++;
    else if (ch === '"' && (depth === 0 || quotesInComments)) {
      quoted = !quoted;
      if (plain) out[out.length - 1] += QUOTED;
    } else if (quoted) continue;
    else if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) {
      depth--;
      if (depth === 0) out[out.length - 1] += " ";
    } else if (depth > 0) continue;
    else if (ch === ";") out.push("");
    else out[out.length - 1] += ch;
  }
  return depth > 0 || quoted ? [] : out;
}

function signers(value: string, quotesInComments: boolean): string[] {
  return results(value, quotesInComments)
    .filter((r) => DKIM_PASS.test(r))
    .map((r) => {
      const identity = SIGNING_IDENTITY.exec(r)?.[1];
      const domain = SIGNING_DOMAIN.exec(r)?.[1] ?? identity?.slice(identity.lastIndexOf("@") + 1) ?? "";
      return domain.toLowerCase();
    })
    .filter((d) => DOMAIN.test(d));
}

/** Domains with dkim=pass in Authentication-Results headers, like ["mail.spokeo.com"]. Both ways of reading one have to agree. */
export function dkimPassDomains(authResults: string[]): string[] {
  return authResults.flatMap((header) => {
    const value = header.replace(HEADER_NAME, "");
    const either = new Set(signers(value, true));
    return signers(value, false).filter((d) => either.has(d));
  });
}
