// Adapted from f-ck_data_brokers (MIT), see THIRD_PARTY_NOTICES.md
import { PdError } from "./errors";
import { onDomain } from "./job-common";
import { readOtherLanguages } from "./reply-languages";
import {
  A_SEARCH,
  ALL_ADDRESSES,
  AUTOMATIC_SUBJECT,
  type BuiltInRule,
  BY_ONE_EMAIL,
  CLOSING,
  CONTRADICTS,
  DELETED_TOO,
  DELETED_WORD,
  DELETION_WORD,
  DETAIL_WORDS,
  HOLDS_OPEN,
  LIST_SENTENCE,
  LOOKED_FURTHER,
  MAYBE_MASKED,
  NO_REFUSAL,
  NOT_A_DELETION,
  NOT_ASKED,
  NOT_THEIR_WORDS,
  NOT_YET_CLAUSE,
  OFF_A_LIST,
  OFFER_TO_CHECK,
  OTHER_DETAIL,
  PRIVACY_INBOX,
  REPLY_RULES,
  type ReplyMeaning,
  type ReplyRule,
  RULED_OUT,
  type RuleMeaning,
  SALE_OPT_OUT,
  SET_ASIDE,
  SHARED_PHRASES,
  STILL_OPEN,
  SUPPRESSED,
  TO_REACH_THEM,
} from "./reply-rules";

export { REPLY_MEANINGS, type ReplyMeaning, type ReplyRule, RULE_MEANINGS, type RuleMeaning } from "./reply-rules";

/**
 * Reads a company's email answer to a privacy request and says what it means.
 * Pure: it opens nothing, sends nothing and keeps nothing. Another module acts
 * on the reading with nobody checking, so a reply that could be read two ways
 * comes back "unclear", never "done" or "no_record".
 *
 * A reply is untrusted text. Links and addresses in it come back as text only,
 * and who really wrote it is the caller's to check (`signed` on a kept email).
 */

/** What is read of a reply once quotes are gone. A company's answer is a page or two; a longer one never closes a request. */
export const MAX_REPLY_READ = 30_000;
/** What is looked at to find where the quotes start. */
const MAX_RAW = 200_000;
const MAX_SUBJECT = 500;
/** Links, or addresses, returned from one reply. */
const MAX_FOUND = 10;

export const DETAIL_KINDS = ["address", "phone", "dob", "email", "listing_url", "device_id", "other"] as const;
export type DetailKind = (typeof DETAIL_KINDS)[number];

export interface ReplyInput {
  from: string;
  subject: string;
  text: string;
  /** Our letter's subject, so words of ours in theirs aren't read as the company's. */
  sentSubject?: string;
  /** Our letter's text. Its sentences are taken out wherever the reply repeats them, however it marks quotes. */
  sentText?: string;
  /** The mail's headers, if at hand: they tell an autoresponder, which refuses nothing, and a delivery report. */
  headers?: MailHeaders;
}

export interface ReplyReading {
  meaning: ReplyMeaning;
  /** Which details they ask for, when they want details ("dob" covers an age). Anything not on the list, or nothing named, is "other". */
  asks: DetailKind[];
  /** Their case or ticket number, if the mail gives one. */
  theirRef: string | null;
  /** Another address they say to write to. Text only: the caller decides whether to trust it. */
  newAddress: string | null;
  /** https links that look like their request form, best first. Text only: the caller decides whether to trust them. */
  formLinks: string[];
  /**
   * Email addresses an outcome names, as written there, so maybe masked (j***e@example.com): compare with
   * `namesAddress`. Empty when it names none or says it covers all. Can hold an address of the company's own.
   */
  mentionsAddresses: string[];
  /** They hold nothing, but say they only searched by one email address. The name and the rest weren't looked for. */
  emailSearchOnly: boolean;
  /** Which rule matched, for the audit log: a rule id, never the mail's text. */
  rule: string;
}

/* Getting to the company's own words -------------------------------------------------- */

/** A help desk's marker. The words around it are theirs. */
const REPLY_MARKER =
  /[#\s-]{0,5}(?:please )?(?:reply|respond|type your (?:reply|response)) above this line[#\s.-]{0,5}/i;
const WROTE_LINE = /^\s*on\b.{0,300}\bwrote\s*:\s*$/i;
/** The same line in any language: a date or time, an address in angle brackets, and a colon at the end. */
const SENDER_LINE =
  /^\s*(?:on|le|el|il|am|op|em|den|på)\b(?=.{0,300}\d[\d:.]\d).{0,300}<[^<>\s@]{1,64}@[^<>\s@]{1,255}>.{0,40}:\s*$/i;
/** Some mail programs keep it all on one line, with the quote after it. */
const WROTE_INLINE =
  /\bon (?:mon|tue|wed|thu|fri|sat|sun|\d|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[^\n]{0,250}?\bwrote ?:/i;
const WROTE_START = /^\s*on\b.{5,200}$/i;
const WROTE_END = /\bwrote\s*:\s*$/i;
const ORIGINAL_LINE =
  /^\s*(?:-{2,}\s*(?:original|forwarded|begin forwarded) (?:message|appointment)\s*-*|begin forwarded message:|_{20,})\s*$/i;
const HEADER_LINE = /^\s*\*?(from|sent|date|to|cc|subject)\s*:\*?(?:\s|$)/i;
const QUOTE_LINE = /^\s*>/;
const SIGNATURE_LINE = /^--\s?$/;
/** Outlook puts From, Sent, To and Subject, in some order, above what it quotes. */
const HEADERS_IN_A_BLOCK = 3;
const HEADER_BLOCK_LINES = 6;
/** Mail programs wrap "On ... wrote:" over up to this many lines. */
const WROTE_LINES = 3;

function startsHeaderBlock(lines: string[], at: number) {
  if (!/^\s*\*?from\s*:/i.test(lines[at]!)) return false;
  const names = lines.slice(at, at + HEADER_BLOCK_LINES).map((l) => HEADER_LINE.exec(l)?.[1]?.toLowerCase());
  return new Set(names.filter(Boolean)).size >= HEADERS_IN_A_BLOCK;
}

/** How many lines an "On ... wrote:" takes from here, or 0. */
function wroteLines(lines: string[], at: number) {
  if (WROTE_LINE.test(lines[at]!) || SENDER_LINE.test(lines[at]!)) return 1;
  if (!WROTE_START.test(lines[at]!)) return 0;
  for (let n = 1; n < WROTE_LINES; n++) {
    const next = lines[at + n];
    if (next === undefined || !next.trim()) return 0;
    if (WROTE_END.test(next)) return n + 1;
  }
  return 0;
}

/**
 * A reply without the emails it quotes and without a signature. An answer
 * written below a quote marked with ">" is kept. Below a quote that isn't
 * marked, theirs and ours can't be told apart, so everything after it goes.
 */
export function stripQuoted(text: string): string {
  const lines = text.slice(0, MAX_RAW).replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (QUOTE_LINE.test(line)) continue;
    const wrote = wroteLines(lines, i);
    if (wrote) {
      const next = lines.slice(i + wrote).find((l) => l.trim());
      if (next !== undefined && !QUOTE_LINE.test(next)) break;
      i += wrote - 1;
      continue;
    }
    if (ORIGINAL_LINE.test(line) || startsHeaderBlock(lines, i)) break;
    if (SIGNATURE_LINE.test(line)) {
      // The signature runs to the quote below it, or to the end.
      while (i + 1 < lines.length && !QUOTE_LINE.test(lines[i + 1]!) && !wroteLines(lines, i + 1)) i++;
      continue;
    }
    const inline = WROTE_INLINE.exec(line);
    if (inline) {
      kept.push(line.slice(0, inline.index));
      break;
    }
    kept.push(line.replace(REPLY_MARKER, " "));
  }
  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Plain quote marks and spaces, so one spelling of each rule is enough. */
const plainMarks = (text: string) =>
  text
    .replace(/[\u2018\u2019\u201b\u02bc\u00b4`]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2010\u2011]/g, "-")
    .replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, "")
    .replace(/[\s\u00a0]+/g, " ")
    .trim();

/** Fewer words than this could be the company's own, so they stay. */
const MIN_QUOTED_WORDS = 3;
const WORD = /[\p{L}\p{N}_]+/gu;

/**
 * The reply without the sentences of our letter, however it wraps, re-spaces
 * or marks them. Our letters name the very outcomes the rules look for, so a
 * quoted one would read as the company's answer.
 */
function withoutOurWords(text: string, letter: string) {
  let out = text;
  const sentences = new Set(
    letter
      .slice(0, MAX_REPLY_READ)
      .split("\n")
      .flatMap((line) => plainMarks(line).split(/(?<=[.!?]) /)),
  );
  for (const sentence of sentences) {
    const words = sentence.match(WORD) ?? [];
    if (words.length < MIN_QUOTED_WORDS) continue;
    const ours = new RegExp(
      String.raw`(?<![\p{L}\p{N}_])${words.join(String.raw`[^\p{L}\p{N}_]+`)}(?![\p{L}\p{N}_])`,
      "giu",
    );
    out = out.replace(ours, " ");
  }
  return out;
}

const REPLY_PREFIX = /^(?:(?:re|fwd?|aw|tr) ?: ?)*/i;

/** Their subject, or nothing when it's only ours sent back. */
function theirSubject(m: ReplyInput) {
  const subject = plainMarks(m.subject.slice(0, MAX_SUBJECT));
  const ours = m.sentSubject ? plainMarks(m.sentSubject).replace(REPLY_PREFIX, "") : "";
  const at = ours ? subject.toLowerCase().indexOf(ours.toLowerCase()) : -1;
  const left = at < 0 ? subject : `${subject.slice(0, at)} ${subject.slice(at + ours.length)}`.trim();
  return left.replace(REPLY_PREFIX, "").trim() ? left : "";
}

interface TheirWords {
  /** Subject and body on one line, in their own spelling. */
  original: string;
  /** The same as the rules read it. */
  flat: string;
  /** Part of the reply was too long to read. */
  cut: boolean;
}

function theirWords(m: ReplyInput): TheirWords {
  const own = stripQuoted(m.text);
  const cut = own.length > MAX_REPLY_READ || m.text.length > MAX_RAW;
  let body = plainMarks(own.slice(0, MAX_REPLY_READ));
  if (m.sentText) body = plainMarks(withoutOurWords(body, m.sentText));
  const subject = theirSubject(m);
  const original = subject ? `${subject}${/[.!?;:]$/.test(subject) ? "" : "."} ${body}` : body;
  return { original, flat: original.toLowerCase().replace(everywhere(NOT_ASKED), " ").replace(/ {2,}/g, " "), cut };
}

/* What it means ------------------------------------------------------------------------- */

const global = new Map<RegExp, RegExp>();
/** The pattern, for replacing every match. */
function everywhere(pattern: RegExp) {
  let all = global.get(pattern);
  if (!all) {
    all = new RegExp(pattern.source, `${pattern.flags}g`);
    global.set(pattern, all);
  }
  return all;
}

/** A question states nothing: "How do I know my data has been deleted?" Its mark stays, since some rules look for one. */
const withoutQuestions = (flat: string) =>
  flat
    .split(/(?<=[.!?;]) /)
    .map((sentence) => (sentence.endsWith("?") ? "?" : sentence))
    .join(" ");

/** What's left of the reply for "done": a sale opt-out or a mailing list alone leaves the deletion open. */
function wordsForDone(flat: string) {
  const text = flat
    .split(LIST_SENTENCE)
    .filter((s) => !SALE_OPT_OUT.test(s) || DELETION_WORD.test(s))
    .join("");
  // "Request completed" beside an opt-out, or beside a mailing list, is only that.
  if (SUPPRESSED.test(text) && !DELETED_WORD.test(text)) return "";
  const offList = text.replace(everywhere(OFF_A_LIST), " ");
  if (offList !== text && !DELETION_WORD.test(offList)) return "";
  return DELETED_TOO.test(offList) ? text : offList;
}

/** What's left for "refused": not a sentence that says the request is still open, nor "if we are unable to verify it". */
function wordsForRefusal(flat: string) {
  let text = flat;
  for (const pattern of NO_REFUSAL) text = text.replace(everywhere(pattern), " ");
  return text
    .split(/([.!?;])/)
    .map((sentence) => (STILL_OPEN.test(sentence) ? " " : sentence.replace(everywhere(NOT_YET_CLAUSE), " ")))
    .join("");
}

/** The reply as the rules for one meaning read it, or null when something in it rules that meaning out. */
function wordsFor(meaning: RuleMeaning, flat: string): string | null {
  const checked = meaning === "no_record" ? flat.replace(everywhere(OFFER_TO_CHECK), "$1") : flat;
  if (RULED_OUT[meaning]?.test(checked)) return null;
  if (meaning === "refused") return wordsForRefusal(flat);
  let text = CLOSING.includes(meaning) ? withoutQuestions(flat) : flat;
  if (meaning === "done") text = wordsForDone(text);
  const aside = SET_ASIDE[meaning];
  return aside ? text.replace(everywhere(aside), " ") : text;
}

interface Verdict {
  meaning: ReplyMeaning;
  rule: string;
}
const UNCLEAR: Verdict = { meaning: "unclear", rule: "none" };

/** The words each meaning reads, worked out once per reply. */
function reader(flat: string) {
  const words = new Map<RuleMeaning, string | null>();
  const wordsOf = (meaning: RuleMeaning) => {
    if (!words.has(meaning)) words.set(meaning, wordsFor(meaning, flat));
    return words.get(meaning) ?? null;
  };
  const matches = (r: BuiltInRule) => {
    const text = wordsOf(r.meaning);
    return text !== null && r.pattern.test(text);
  };
  return { flat, wordsOf, matches };
}
type Reader = ReturnType<typeof reader>;

/** "Your request is complete" says nothing of the data, so it gives way to whatever else the reply says. */
const saysOtherwise = (read: Reader) =>
  NOT_A_DELETION.test(read.flat) || REPLY_RULES.some((o) => HOLDS_OPEN.includes(o.meaning) && read.matches(o));

function byBuiltInRules(read: Reader, automatic: boolean): Verdict {
  for (const r of REPLY_RULES) {
    if (!read.matches(r)) continue;
    if (r.weak && saysOtherwise(read)) continue;
    if (r.meaning === "refused" && automatic) return { meaning: "received", rule: `automatic:${r.id}` };
    return { meaning: r.meaning, rule: r.id };
  }
  return readOtherLanguages(read.flat) ?? UNCLEAR;
}

/**
 * A person's phrases first, newest first, then the shared ones. In each list a
 * receipt is tried last, so it never hides what the same reply asks for. A
 * phrase reads the same words as the built-in rules for its meaning, and one
 * that closes a request gives way to anything the company still wants.
 */
function byPhrases(read: Reader, taught: readonly ReplyRule[], builtIn: Verdict): Verdict | null {
  const receiptsLast = <T extends ReplyRule>(rules: T[]) => [
    ...rules.filter((r) => r.meaning !== "received"),
    ...rules.filter((r) => r.meaning === "received"),
  ];
  const lists = [
    ...receiptsLast([...taught].reverse()).map((r) => ({ ...r, rule: `taught:${r.meaning}` })),
    ...receiptsLast([...SHARED_PHRASES]).map((r) => ({ ...r, rule: `shared:${r.id}` })),
  ];
  for (const { meaning, phrase, rule } of lists) {
    if (!phrase || !read.wordsOf(meaning)?.includes(phrase)) continue;
    if (CLOSING.includes(meaning) && HOLDS_OPEN.includes(builtIn.meaning)) return builtIn;
    if (meaning === "received" && (builtIn.meaning === "moved" || builtIn.meaning === "bounced")) return builtIn;
    return { meaning, rule };
  }
  return null;
}

/** What can't stand beside an outcome. A link can: many closing emails end with a survey, and a form is for next time. */
const DEMANDS: readonly ReplyMeaning[] = ["bounced", "wants_id", "wants_details", "moved"];

/**
 * An outcome only stands when nothing else in the reply speaks against it and
 * all of the reply was read. Nobody checks what comes next, so "unclear" and
 * one more letter is better than a request closed by mistake.
 */
function withoutDoubt(read: Reader, verdict: Verdict, cut: boolean): Verdict {
  if (!CLOSING.includes(verdict.meaning)) return verdict;
  if (cut) return { meaning: "unclear", rule: "too-long" };
  const against = REPLY_RULES.find((r) => DEMANDS.includes(r.meaning) && read.matches(r))?.id;
  if (against) return { meaning: "unclear", rule: `mixed:${against}` };
  if (CONTRADICTS.test(read.wordsOf("refused") ?? "")) return { meaning: "unclear", rule: "mixed:refusal" };
  return verdict;
}

function meaningOf(words: TheirWords, automatic: boolean, taught: readonly ReplyRule[]): Verdict {
  const read = reader(words.flat);
  const builtIn = byBuiltInRules(read, automatic || AUTOMATIC_SUBJECT.test(words.flat));
  const verdict = byPhrases(read, taught, builtIn) ?? builtIn;
  return withoutDoubt(read, verdict, words.cut);
}

/* What else it says ------------------------------------------------------------------------ */

/**
 * The sentences that ask, and only those: a detail named anywhere else is not
 * asked for, and more must not be sent than was. A list numbered "1." or
 * "2." is part of its sentence. When the asking sentence names nothing ("please
 * send the following details."), the next one is read too.
 */
function detailsAsked(read: string): DetailKind[] {
  const sentences = read.split(LIST_SENTENCE).filter((_, i) => i % 2 === 0);
  const asking = REPLY_RULES.filter((r) => r.meaning === "wants_details");
  const kinds = new Set<DetailKind>();
  const add = (sentence: string) => {
    for (const { kind, pattern } of DETAIL_WORDS) if (pattern.test(sentence)) kinds.add(kind);
    if (OTHER_DETAIL.test(sentence)) kinds.add("other");
  };
  sentences.forEach((sentence, i) => {
    // The mark is part of what some rules look for.
    if (!asking.some((r) => r.pattern.test(`${sentence.trim()}.`))) return;
    const before = kinds.size;
    add(sentence);
    if (kinds.size === before && /\b(?:following|below)\b/.test(sentence)) add(sentences[i + 1] ?? "");
  });
  return kinds.size ? DETAIL_KINDS.filter((k) => kinds.has(k)) : ["other"];
}

const REF_LABEL =
  /\b(?:ticket|case|request|reference|ref|incident|inquiry|enquiry|submission|dsar|dsr)(?: (?:number|no\.?|num|id)|(?:no\.?|id))?(?: is)? ?(?:[:#] ?)?(?:\(#? ?|# ?)?([a-z0-9][\w-]{3,40})|#([a-z]{2,8}-\d{3,20})\b|\b((?:dsar|dsr|req|case|tkt|inc)-\d{4,20})\b/gi;
const DATE_OR_PHONE = /^(?:\d{1,4}[-_]\d{1,2}[-_]\d{1,4}|\d{3}-\d{3}-\d{4})$/;
const MIN_REF = 4;

/** Their own number for the request, for quoting in a follow-up. A number has a digit; a date or a phone number isn't one. */
function theirRefIn(original: string): string | null {
  for (const m of original.matchAll(REF_LABEL)) {
    const ref = (m[1] ?? m[2] ?? m[3] ?? "").replace(/[-_]+$/, "");
    if (ref.length >= MIN_REF && /\d/.test(ref) && !DATE_OR_PHONE.test(ref)) return ref;
  }
  return null;
}

/** The address in a From header, or a bare one, in lower case. */
const addressOf = (from: string) =>
  (/<([^<>\s]{3,320})>/.exec(from.slice(0, MAX_SUBJECT))?.[1] ?? from.slice(0, MAX_SUBJECT)).trim().toLowerCase();
const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1);

/** Whole addresses only: one cut short at an odd letter would name a different domain from the one written. */
const ADDRESS =
  /(?<![\p{L}\p{N}_.+-])[\w.+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,8}(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}])/gu;
/** Words this far before a link or an address say what it's for. */
const CONTEXT = 120;
const THIS_MAILBOX = /\b(?:this|the|our) (?:e-?mail address|address|inbox|mailbox|e-?mail) ?[(:,]? ?$/;
const NO_REPLY = /^(?:no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster)\b/;
const PRIVACY_ADDRESS = new RegExp(`^${PRIVACY_INBOX}`);

/** Where a reply that says "not here" sends the request: a privacy mailbox if it lists one, else the first it names after saying so. */
function newAddressIn(read: string, from: string): string | null {
  const said = REPLY_RULES.filter((r) => r.meaning === "moved")
    .map((r) => read.search(r.pattern))
    .filter((at) => at >= 0);
  const start = said.length ? Math.min(...said) : 0;
  const found = [...read.matchAll(ADDRESS)]
    .filter((m) => m.index >= start && !THIS_MAILBOX.test(read.slice(Math.max(0, m.index - CONTEXT), m.index)))
    .map((m) => m[0])
    .filter((address) => address !== from && !NO_REPLY.test(address));
  return found.find((address) => PRIVACY_ADDRESS.test(address)) ?? found[0] ?? null;
}

const LINK = /https:\/\/[^\s"<>')\]]{4,2000}/g;
const POLICY_PAGE =
  /\/(?:privacy[-_]?(?:policy|notice|statement)|terms(?:[-_]of[-_](?:use|service))?|cookies?(?:[-_]policy)?)(?:\.html?)?\/?$/;
const NOT_A_PAGE = /\.(?:png|jpe?g|gif|svg|webp|css|ico)$/;

/** How much a link looks like the form: its own path first, then the words before it. 0 is not a form. */
function formPoints(url: URL, before: string) {
  const path = decoded(url.pathname);
  if (POLICY_PAGE.test(path) || NOT_A_PAGE.test(path) || /\bunsubscribe\b/.test(path)) return 0;
  if (/(?:^|[/_-])(?:delete|deletion|erase|erasure)(?:[/_.-]|$)/.test(path)) return 5;
  if (/\bunsubscribe\b/.test(before)) return 0;
  if (/delet|eras/.test(before)) return 4;
  if (/(?:^|[/_-])(?:opt[-_]?out|portal|removal|suppression(?:-requests?)?)(?:[/_.-]|$)/.test(path)) return 3;
  return /form|portal|request|privacy|opt[- ]?out/.test(`${before} ${path}`) ? 2 : 1;
}

function decoded(text: string) {
  try {
    return decodeURIComponent(text).toLowerCase();
  } catch {
    return text.toLowerCase();
  }
}

/**
 * Links that look like their form, best first. One that carries an email
 * address was made for one person: opening it would tell them who read the
 * mail, and it can hide where it goes, so it's left out.
 */
function formLinksIn(original: string): string[] {
  const found = new Map<string, number>();
  let previous = 0;
  for (const m of original.matchAll(LINK)) {
    const text = m[0].replace(/[.,;:!?]+$/, "");
    const before = original.slice(Math.max(previous, m.index - CONTEXT), m.index).toLowerCase();
    previous = m.index + m[0].length;
    if (!URL.canParse(text) || decoded(text).includes("@")) continue;
    const points = formPoints(new URL(text), before);
    if (points > (found.get(text) ?? 0)) found.set(text, points);
  }
  return [...found]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_FOUND)
    .map(([link]) => link);
}

/** The addresses an outcome names. The sender's own don't count, and "all the addresses you gave" leaves none out. */
function addressesNamed(flat: string, from: string): string[] {
  const text = flat.replace(everywhere(NOT_THEIR_WORDS), " ");
  if (ALL_ADDRESSES.test(text)) return [];
  const named = [...text.matchAll(MAYBE_MASKED)]
    .map((m) => m[0])
    .filter((a) => a !== from && !NO_REPLY.test(a) && !PRIVACY_ADDRESS.test(a));
  return [...new Set(named)].slice(0, MAX_FOUND);
}

function searchedByOneEmail(flat: string) {
  const text = flat.replace(everywhere(NOT_THEIR_WORDS), " ");
  if (LOOKED_FURTHER.test(text) || ALL_ADDRESSES.test(text)) return false;
  return text.split(/[!?;]|\.(?=\s|$)/).some((s) => BY_ONE_EMAIL.test(s) && A_SEARCH.test(s) && !TO_REACH_THEM.test(s));
}

/** Whether an address a reply names is this one, written out or masked (j***e@example.com). */
export function namesAddress(named: string, address: string): boolean {
  const [theirs, ours] = [named.toLowerCase(), address.toLowerCase()];
  if (theirs === ours) return true;
  const mask = /^([\w+-])[*•x.]{2,}([\w+-]?)@(.+)$/.exec(theirs);
  if (!mask) return false;
  const [local, domain] = [ours.slice(0, ours.lastIndexOf("@")), domainOf(ours)];
  return mask[3] === domain && local.startsWith(mask[1]!) && local.endsWith(mask[2]!);
}

/* The reading ------------------------------------------------------------------------------- */

const isAutomatic = (m: ReplyInput) => Boolean(m.headers && isAutomaticReply(m.headers));

/** A delivery report says one thing, whether the letter arrived. Mail dressed as one gets nothing else read into it. */
function meaningOfReport(m: ReplyInput): Verdict {
  const report = bounceOf(m);
  if (report.bounced) return { meaning: "bounced", rule: "delivery-report" };
  return { meaning: "unclear", rule: report.delayed ? "still-trying" : "delivery-report" };
}

/**
 * What a reply means and what it asks for. `extraRules` are phrases a person
 * taught, oldest first, already through `normalizeTaughtRule`.
 */
export function readReply(m: ReplyInput, extraRules: readonly ReplyRule[] = []): ReplyReading {
  const words = theirWords(m);
  const from = addressOf(m.from);
  const { meaning, rule } = isDeliveryReport(m) ? meaningOfReport(m) : meaningOf(words, isAutomatic(m), extraRules);
  return {
    meaning,
    rule,
    asks: meaning === "wants_details" ? detailsAsked(wordsFor("wants_details", words.flat) ?? words.flat) : [],
    theirRef: meaning === "bounced" ? null : theirRefIn(words.original),
    newAddress: meaning === "moved" ? newAddressIn(words.flat, from) : null,
    formLinks: meaning === "use_form" ? formLinksIn(words.original) : [],
    mentionsAddresses: CLOSING.includes(meaning) ? addressesNamed(words.flat, from) : [],
    emailSearchOnly: meaning === "no_record" && searchedByOneEmail(words.flat),
  };
}

/* Mail that never arrived ----------------------------------------------------------------------- */

export type MailHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;

function headerValues(headers: MailHeaders | undefined, name: string): string[] {
  return Object.entries(headers ?? {})
    .filter(([key]) => key.toLowerCase() === name)
    .flatMap(([, value]) => value ?? [])
    .map(String);
}

export interface Bounce {
  /** The letter didn't arrive, and the mail server has given up. */
  bounced: boolean;
  /** The address itself is dead. False for a full mailbox or a server that was down: the same address may work later. */
  permanent: boolean;
  /** The address that failed, when the notice names it. */
  address: string | null;
  /** Not there yet, but the mail server is still trying. */
  delayed: boolean;
}

const DAEMON = /^(?:mailer-daemon|postmaster|mail-daemon)(?:[+.-][\w.+-]*)?@/;
const DELAYED =
  /\b(?:delivery (?:incomplete|delayed|status notification \(delay\))|(?:has been|is|was) delayed|still (?:trying|being retried)|will (?:keep trying|(?:be )?retr(?:y|ied)|continue to (?:try|be tried))|not yet been delivered|no action is required on your part|this is a warning message only)\b/;
const GAVE_UP =
  /\b(?:failed permanently|permanent(?:ly)? (?:fail|error)|undeliverable|undelivered mail returned|giving up|gave up|could ?n[o']t be delivered|wasn't delivered|was not delivered|delivery has failed|\(failure\)|address (?:not found|couldn't be found)|user unknown|no such (?:user|recipient|address))\b/;
const MAY_WORK_LATER =
  /\b(?:mailbox (?:is )?full|over quota|quota exceeded|out of storage|inbox is full|too many messages|connection timed out|temporar(?:y|ily))\b/;
/** Enhanced status codes (RFC 3463): 5.x.x is for good, 4.x.x is not, and x.2.2 is a full mailbox. */
const STATUS = /(?:^|\n)[ \t]*status: *([245])\.(\d{1,3})\.(\d{1,3})/;
const INLINE_STATUS = /\b(?:[45]\d\d)[ -]([45])\.(\d{1,3})\.(\d{1,3})\b/;
const ACTION = /(?:^|\n)[ \t]*action: *(failed|delayed|delivered|relayed|expanded)/;
const FAILED_RECIPIENT = /(?:^|\n)[ \t]*(?:final|original)-recipient: *(?:rfc822; *)?<?([\w.+-]{1,64}@[\w.-]{1,253}\w)/;
const TO_WHOM =
  /\b(?:delivered to|deliver to|recipients?(?: failed)?(?: permanently)?:?|message to|address(?:es)?:?|for) *<?([\w.+-]{1,64}@[\w.-]{1,253}\w)|<([\w.+-]{1,64}@[\w.-]{1,253}\w)>:/;

type MailLike = { from: string; subject: string; text: string; headers?: MailHeaders };
const FAILED_HEADER = "x-failed-recipients";

const isDeliveryReport = (m: MailLike) =>
  DAEMON.test(addressOf(m.from)) ||
  headerValues(m.headers, FAILED_HEADER).length > 0 ||
  headerValues(m.headers, "content-type").some((v) => /report-type="?delivery-status/i.test(v));

/**
 * Whether a mail is a delivery failure, read from its own words and, when
 * given, its headers. It doesn't say the notice is genuine: anyone can write
 * "mailer-daemon" in front of their own domain, so the caller checks that it
 * names the address the letter went to and who signed it.
 */
export function bounceOf(m: MailLike): Bounce {
  const none: Bounce = { bounced: false, permanent: false, address: null, delayed: false };
  if (!isDeliveryReport(m)) return none;
  const reported = headerValues(m.headers, FAILED_HEADER);

  const raw = `${m.subject.slice(0, MAX_SUBJECT)}\n${m.text.slice(0, MAX_REPLY_READ)}`.replace(/\r/g, "").toLowerCase();
  const text = plainMarks(raw);
  const action = ACTION.exec(raw)?.[1];
  const status = STATUS.exec(raw) ?? INLINE_STATUS.exec(text);
  const gaveUp = action ? action === "failed" : status?.[1] === "5" || GAVE_UP.test(text) || reported.length > 0;
  const delayed = action ? action === "delayed" : DELAYED.test(text) && !(status?.[1] === "5" || reported.length > 0);
  const to = TO_WHOM.exec(text);
  const address =
    FAILED_RECIPIENT.exec(raw)?.[1] ?? reported[0]?.split(",")[0]?.trim().toLowerCase() ?? to?.[1] ?? to?.[2];
  if (delayed) return { ...none, address: address ?? null, delayed: true };
  if (!gaveUp) return none;
  const full = status?.[2] === "2" && status[3] === "2";
  const later = full || status?.[1] === "4" || MAY_WORK_LATER.test(text);
  return { bounced: true, permanent: !later, address: address ?? null, delayed: false };
}

/** Whether the headers say an autoresponder sent it (RFC 3834, or the common X-Autoreply). A ticket system's own mail isn't one. */
export const isAutomaticReply = (headers: MailHeaders): boolean =>
  headerValues(headers, "auto-submitted").some((v) => /^\s*auto-replied\b/i.test(v)) ||
  headerValues(headers, "x-autoreply").some((v) => v.trim().toLowerCase() === "yes");

/* Services that answer for many companies ------------------------------------------------------- */

/**
 * Hosts of services that run privacy requests or help desks for many
 * companies. Mail from one is the company's only if it answers our letter,
 * and being on the list says nothing about which company it is (onPlatformOf).
 */
export const REQUEST_PLATFORMS: readonly string[] = [
  "atlassian.net",
  "datagrail.io",
  "datasubject.com",
  "dporganizer.com",
  "fmnotify.com",
  "ketch.com",
  "onetrust.com",
  "osano.com",
  "privacypillar.com",
  "saymine.io",
  "securiti.ai",
  "servicetitan.com",
  "termly.io",
  "transcend.io",
  "trustarc.com",
  "trustarc.eu",
  "trustsuperset.com",
  "truyo.com",
  "usepylon.com",
  "zendesk.com",
];

/** Whether a host, or an email address's domain, belongs to one of those services. */
export function onRequestPlatform(hostOrAddress: string): boolean {
  const host = domainOf(addressOf(hostOrAddress));
  return REQUEST_PLATFORMS.some((p) => onDomain(host, p));
}

/** Among those, the ones where anyone can open an account under a name they pick. */
const OPEN_TO_ANYONE: readonly string[] = [
  "atlassian.net",
  "osano.com",
  "saymine.io",
  "servicetitan.com",
  "termly.io",
  "usepylon.com",
  "zendesk.com",
];
/** A shorter name is too easily part of someone else's. */
const LEAST_TENANT_NAME = 4;
const lettersOnly = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Whether a host on one of those services can be the company's. Where anyone
 * can open an account, its own part of the host ("acme" in acme.zendesk.com)
 * must be one of the company's names.
 */
export function onPlatformOf(hostOrAddress: string, names: readonly string[]): boolean {
  const host = domainOf(addressOf(hostOrAddress));
  if (!onRequestPlatform(host)) return false;
  const open = OPEN_TO_ANYONE.find((p) => onDomain(host, p));
  if (!open) return true;
  const own = host.slice(0, -open.length).split(".").map(lettersOnly).filter(Boolean);
  return names.map(lettersOnly).some((n) => n.length >= LEAST_TENANT_NAME && own.some((label) => label.startsWith(n)));
}

/* Rules a person teaches --------------------------------------------------------------------------- */

const MIN_PHRASE_WORDS = 2;
const MAX_PHRASE_WORDS = 12;
const MAX_PHRASE_LENGTH = 120;
/** In nearly every reply. A phrase that closes a request needs at least one other word. */
const EVERYDAY_WORDS = new Set(
  `a an the and or but of to in on at for from by with as is are was were be been being has have had do does did will
  would can could shall should may might must this that these those it its we us our ours you your yours i me my they
  them their he she his her not no yes please thank thanks kindly regards dear hello hi team support privacy customer
  service department request requests requested email e mail message letter inquiry enquiry ticket case reference
  response reply data information personal details record records account file received receive receipt contact contacted
  contacting about regarding concerning further additional any all some more other time now today soon here there so if
  when which who what process processed processing review reviewed handle handled s`.split(/\s+/),
);
const CLOSES_BY: Partial<Record<ReplyMeaning, string>> = {
  done: "deleted",
  suppressed: "opted out",
  no_record: "not held",
};

/**
 * Checks a phrase a person taught and puts it in the form replies are read in.
 * It's matched as plain text in every company's replies, so it can't be so
 * common that it closes requests that are still open, and can't name anyone.
 */
export function normalizeTaughtRule(input: { meaning: string; phrase: string }): ReplyRule {
  const invalid = (message: string, field: string) => new PdError("invalid_reply_rule", message, { field });
  const known = REPLY_RULES.map((r) => r.meaning);
  const meaning = known.find((k) => k === input.meaning);
  if (!meaning) throw invalid("Pick what a reply with these words means.", "meaning");
  const phrase = plainMarks(input.phrase).toLowerCase();
  const words = phrase.split(" ").filter(Boolean);
  if (words.length < MIN_PHRASE_WORDS || words.length > MAX_PHRASE_WORDS || phrase.length > MAX_PHRASE_LENGTH)
    throw invalid(
      `Give ${MIN_PHRASE_WORDS} to ${MAX_PHRASE_WORDS} words from the reply. A short piece that carries the meaning is enough.`,
      "phrase",
    );
  if (/[\d@/]/.test(phrase))
    throw invalid("Leave out numbers, addresses and links. A rule can't hold anything about a person.", "phrase");
  if (/[\\[\]{}()|^$*+<>?]/.test(phrase))
    throw invalid("Use plain words from the reply. Symbols like * or ( have no special meaning here.", "phrase");
  const closes = CLOSES_BY[meaning];
  if (closes && (phrase.match(WORD) ?? []).every((w) => EVERYDAY_WORDS.has(w)))
    throw invalid(
      `Almost every reply has those words, so they would close requests that are still open. Give the words that say it is ${closes}.`,
      "phrase",
    );
  return { meaning, phrase };
}
