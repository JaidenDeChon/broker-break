/**
 * Reads the HTML of an email as text. Anyone can write to an inbox, so the
 * time this takes grows only with the email's length: every search here moves
 * forward and never goes over the same part twice. Keep it that way.
 */

const DROPPED = /<(script|style|title|head)\b|<!--/gi;
const COMMENT_END = /-->/g;
const LINE_ENDS = /<br\s*\/?>|<\/(?:p|div|tr|li|h\d)>/gi;
/** Only from where a run of spaces starts, or each space in it would be tried in turn. */
const SPACE_BEFORE_LINE_END = /(?<![ \t])[ \t]+\n/g;
const LAST_CODE_POINT = 0x10ffff;

/** Without scripts, styles, the head and comments, contents included. One that never ends stays: its tag goes later. */
function withoutHidden(html: string): string {
  const kept: string[] = [];
  const endOf = new Map<string, RegExp>();
  const neverEnds = new Set<string>();
  let from = 0;
  for (const open of html.matchAll(DROPPED)) {
    const name = open[1]?.toLowerCase() ?? "";
    if (open.index < from || neverEnds.has(name)) continue;
    let end = endOf.get(name);
    if (!end) {
      end = name ? new RegExp(`</${name}>`, "gi") : new RegExp(COMMENT_END);
      endOf.set(name, end);
    }
    end.lastIndex = open.index;
    if (!end.test(html)) {
      neverEnds.add(name);
      continue;
    }
    kept.push(html.slice(from, open.index));
    from = end.lastIndex;
  }
  kept.push(html.slice(from));
  return kept.join("");
}

/** Every tag replaced. After the last ">" there is no whole tag, so nothing there is looked at. */
export function withoutTags(html: string, instead = ""): string {
  const end = html.lastIndexOf(">") + 1;
  return html.slice(0, end).replace(/<[^>]+>/g, instead) + html.slice(end);
}

const character = (code: number) => (code <= LAST_CODE_POINT ? String.fromCodePoint(code) : "");

/** An email's HTML as plain text. */
export const htmlToText = (html: string) =>
  withoutTags(withoutHidden(html).replace(LINE_ENDS, "\n"))
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => character(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => character(Number.parseInt(n, 16)))
    .replace(/&(rsquo|lsquo);/g, "'")
    .replace(/&(rdquo|ldquo);/g, '"')
    .replace(/&(mdash|ndash);/g, "-")
    .replace(SPACE_BEFORE_LINE_END, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const LINK_START = /<a\b/gi;
const LINK_END = /<\/a>|<a\b/gi;
const HREF = /href\s*=\s*["']([^"']+)["']/gi;

/** The links in an email's HTML, each with the words it shows. */
export function linksIn(html: string): { href: string; label: string }[] {
  const out: { href: string; label: string }[] = [];
  const start = new RegExp(LINK_START);
  const end = new RegExp(LINK_END);
  while (start.test(html)) {
    const tagEnd = html.indexOf(">", start.lastIndex);
    if (tagEnd < 0) break;
    const href = [...html.slice(start.lastIndex, tagEnd).matchAll(HREF)].at(-1)?.[1];
    end.lastIndex = tagEnd + 1;
    const next = end.exec(html);
    if (!next) break;
    if (href) out.push({ href, label: withoutTags(html.slice(tagEnd + 1, next.index), " ") });
    start.lastIndex = next.index;
  }
  return out;
}
