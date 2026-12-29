import { describe, expect, test } from "bun:test";
import { PdError } from "../src/errors";
import {
  bounceOf,
  isAutomaticReply,
  MAX_REPLY_READ,
  namesAddress,
  normalizeTaughtRule,
  onRequestPlatform,
  REPLY_MEANINGS,
  REQUEST_PLATFORMS,
  type ReplyInput,
  type ReplyMeaning,
  readReply,
  stripQuoted,
} from "../src/reply-reader";
import * as rules from "../src/reply-rules";
import { REPLY_SAMPLES } from "./fixtures/reply-samples";

const FROM = "Example Broker <privacy@broker.example.com>";
const OUR_SUBJECT = "Opt-out and deletion request: Jane Example";
const OUR_LETTER = `Hello,

I'm writing about my own personal information. Please delete what you hold about me and opt me out of its sale.
Please confirm once my data has been deleted, or state the specific reason any part of this request is declined.
Your last email said my listing was removed, and it is still up.
If you hold no record matching these details, please say so.
You do not need a copy of my passport or any government-issued ID.

Full name: Jane Example
Email address: jane@example.com

Thank you,
Jane Example`;

const read = (text: string, more: Partial<ReplyInput> = {}, taught?: rules.ReplyRule[]) =>
  readReply({ from: FROM, subject: "", text, ...more }, taught);
const meaningOf = (text: string, more?: Partial<ReplyInput>) => read(text, more).meaning;
const quoted = (text: string) =>
  text
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");

describe("what a reply means", () => {
  for (const meaning of REPLY_MEANINGS) {
    test(`${meaning}: every sample`, () => {
      const misread = REPLY_SAMPLES[meaning]
        .map((text) => ({ text, got: read(text) }))
        .filter(({ got }) => got.meaning !== meaning)
        .map(({ text, got }) => `${got.meaning} (${got.rule}): ${text}`);
      expect(misread).toEqual([]);
      expect(REPLY_SAMPLES[meaning].length).toBeGreaterThan(0);
    });
  }

  test("the rule named is an id, never the mail's text", () => {
    const ids = new Set([
      ...rules.REPLY_RULES.flatMap((r) => [r.id, `automatic:${r.id}`, `mixed:${r.id}`]),
      ...rules.SHARED_PHRASES.map((r) => `shared:${r.id}`),
      "none",
      "mixed:refusal",
    ]);
    for (const text of Object.values(REPLY_SAMPLES).flat()) expect(ids).toContain(read(text).rule);
    expect(new Set(rules.REPLY_RULES.map((r) => r.id)).size).toBe(rules.REPLY_RULES.length);
  });

  test("curly quote marks, odd spaces and line breaks change nothing", () => {
    expect(meaningOf("We’ve\u00a0deleted\nyour   data.")).toBe("done");
    expect(meaningOf("We don’t have any\r\ndata about you.")).toBe("no_record");
    expect(meaningOf("Your data has been de\u00adleted.")).toBe("done");
  });

  test("the subject counts, except when it's only ours", () => {
    expect(meaningOf("Hello Jane.", { subject: "Your data has been deleted" })).toBe("done");
    expect(meaningOf("Hello Jane.", { subject: "Automatic reply: away" })).toBe("unclear");
    expect(
      meaningOf("Hello Jane.", { subject: "Re: My data has been deleted?", sentSubject: "My data has been deleted?" }),
    ).toBe("unclear");
  });

  test("an autoresponder refuses nothing, by its subject or its headers", () => {
    const text = "We are unable to process requests until Monday.";
    expect(meaningOf(text)).toBe("refused");
    expect(meaningOf(text, { subject: "Out of Office: Re: hello" })).toBe("received");
    expect(meaningOf(text, { headers: { "Auto-Submitted": "auto-replied" } })).toBe("received");
    expect(meaningOf("Please send a copy of your passport.", { headers: { "X-Autoreply": "yes" } })).toBe("wants_id");
  });
});

describe("an outcome only stands when nothing speaks against it", () => {
  const cases: Record<string, ReplyMeaning> = {
    // A demand or a refusal beside it.
    "Your information has been deleted. To delete the rest, please send a copy of your passport.": "unclear",
    "We have deleted your data. We also need your date of birth to find your other records.": "unclear",
    "We have deleted your marketing data. Your request to delete your credit file has been denied.": "unclear",
    "We removed one listing. We cannot delete your other records.": "done",
    "We have deleted one listing. We will not delete the remaining records.": "unclear",
    "Your data was deleted. We could not verify your identity for the second request.": "unclear",
    // What nobody can do anything about doesn't undo it.
    "Your data has been deleted. We cannot remove your information from other websites or search engines.": "done",
    "Your data has been deleted, except for data that is exempt under federal law.": "done",
    // Only part of it.
    "We have deleted some of your information.": "unclear",
    "Most of your data has been removed.": "unclear",
    "Your request has been partially completed.": "unclear",
    // Something else is gone or finished.
    "The attachment was removed by our security filter.": "unclear",
    "Your request has been removed from the queue.": "unclear",
    "Data that has been deleted cannot be restored.": "unclear",
    "Your identity verification has been completed.": "unclear",
    "We have completed our initial review.": "unclear",
    "Your access request has been completed.": "unclear",
    "Your payment has been processed.": "unclear",
    "Your request has been completed. Attached please find the personal information we hold about you.": "unclear",
    "We have completed processing your request to know.": "unclear",
    "We've processed your request and will not be able to delete your data because it is publicly available.":
      "unclear",
    "Your information was removed from one of our sites. The other sites require a separate request.": "unclear",
    // What stays true of a deletion.
    "We removed your listing. If you find another one, please send us the link to the listing.": "done",
    "Hello, your opt out request has been completed. The records have been removed from our site.": "done",
    "We've completed your deletion request. Search engines may take up to 72 hours to update.": "done",
    // They hold something after all.
    "Your email address does not exist in our database of customers, however your record is on our site.": "unclear",
    "We have no records of you in our people search, but our background check division may have some.": "unclear",
    "We do not have any information about you other than your purchase history.": "unclear",
    "We do not have any information about you other than the information in your email.": "no_record",
    "We were unable to find a match. Please provide any previous addresses and your age.": "wants_details",
    "Unfortunately we have no record of you. To help us search, reply with your date of birth.": "wants_details",
    // What they may ask later isn't asked now.
    "We received your request. If we need to verify your identity we may ask for government-issued ID.": "received",
    "We only process requests from residents of states with privacy laws.": "refused",
    // Questions state nothing.
    "How do I know my data has been deleted? See our help page.": "unclear",
    "Would you like to know if your record was removed? Ask us.": "unclear",
    // A refusal that mentions deletion, and a promise of it.
    "We are unable to verify your identity, so your data has not been deleted.": "refused",
    "We have declined your request to have your data deleted.": "refused",
    "Your data will be deleted within 45 days.": "received",
    "If we find no record of you, we will tell you.": "unclear",
    // Searches that found nothing out.
    "We found no problem with the information in your letter.": "unclear",
    "We could not find the signed form with your information.": "unclear",
    "We were unable to locate your record because you did not include an address.": "unclear",
    "We could not find your record as your letter has no date of birth.": "unclear",
    "We have no information about when this will be finished.": "unclear",
    "We have no data sharing agreements.": "unclear",
    // A receipt that says how to file it properly.
    "Thank you for contacting us. We have received your email. Privacy requests must be submitted through our portal: https://broker.example.com/privacy-request":
      "use_form",
  };
  for (const [text, meaning] of Object.entries(cases)) {
    test(`${meaning}: ${text}`, () => expect(meaningOf(text)).toBe(meaning));
  }

  test("a reply too long to read to the end closes nothing", () => {
    const long = `Your data has been deleted. ${"Lorem ipsum dolor. ".repeat(MAX_REPLY_READ / 10)}`;
    expect(read(long)).toMatchObject({ meaning: "unclear", rule: "too-long" });
    expect(meaningOf(long.replace("Your data has been deleted.", "Please send your passport."))).toBe("wants_id");
  });
});

describe("our own words, quoted back", () => {
  const theirs = "Thank you, we are still working on it.";
  const styles: Record<string, string> = {
    marked: `${theirs}\n\nOn Mon, Nov 30, 2026 at 9:00 AM Jane Example <jane@example.com> wrote:\n\n${quoted(OUR_LETTER)}`,
    "wrapped header": `${theirs}\n\nOn Mon, Nov 30, 2026 at 9:00 AM Jane Example\n<jane@example.com> wrote:\n${quoted(OUR_LETTER)}`,
    unmarked: `${theirs}\n\nOn Mon, Nov 30, 2026 at 9:00 AM Jane Example <jane@example.com> wrote:\n${OUR_LETTER}`,
    "one line": `${theirs} On Mon, Nov 30, 2026 at 9:00 AM Jane Example <jane@example.com> wrote: ${OUR_LETTER}`,
    outlook: `${theirs}\n\nFrom: Jane Example <jane@example.com>\nSent: Monday, November 30, 2026 9:00 AM\nTo: privacy@broker.example.com\nSubject: ${OUR_SUBJECT}\n\n${OUR_LETTER}`,
    original: `${theirs}\n\n-----Original Message-----\n${OUR_LETTER}`,
    "another language": `${theirs}\n\nAm 30.11.2026 um 09:00 schrieb Jane Example <jane@example.com>:\n${quoted(OUR_LETTER)}`,
  };
  for (const [style, text] of Object.entries(styles)) {
    test(`${style}: dropped without knowing the letter`, () => {
      expect(stripQuoted(text)).toBe(theirs);
      expect(meaningOf(text, { subject: `Re: ${OUR_SUBJECT}`, sentSubject: OUR_SUBJECT })).toBe("unclear");
    });
  }

  test("an answer written below a marked quote is read", () => {
    const text = `On Mon, Nov 30, 2026 Jane Example <jane@example.com> wrote:\n${quoted(OUR_LETTER)}\n\nWe were unable to locate any records matching the information provided.`;
    expect(meaningOf(text)).toBe("no_record");
  });

  test("with the letter at hand, its sentences go however they were re-spaced", () => {
    const mangled = OUR_LETTER.replace(/\s+/g, " ").replace(/,/g, " ,").replace(/'/g, "’").replace(/\./g, " .");
    const text = `${theirs}\n\n${mangled}`;
    expect(meaningOf(text)).not.toBe("unclear");
    expect(meaningOf(text, { sentText: OUR_LETTER })).toBe("unclear");
    expect(meaningOf(`Your record was removed. ${mangled}`, { sentText: OUR_LETTER })).toBe("done");
  });

  test("signatures go, and the company's own text stays", () => {
    expect(stripQuoted("Your data has been deleted.\n-- \nSam\nWe never ask for your passport")).toBe(
      "Your data has been deleted.",
    );
    expect(stripQuoted("##- Please type your reply above this line -##\nWe got it.")).toBe("We got it.");
    expect(stripQuoted("Please send:\nFrom: the date you moved\nYour address")).toBe(
      "Please send:\nFrom: the date you moved\nYour address",
    );
  });
});

describe("what else a reply says", () => {
  test("the details they ask for, and no others", () => {
    const cases: [string, string[]][] = [
      ["Please provide your date of birth and current address so we can search again.", ["address", "dob"]],
      ["Your phone number is safe with us. We need your date of birth.", ["dob"]],
      ["Please reply with the following information: 1. Full name 2. Phone number 3. ZIP code", ["address", "phone"]],
      ["Please provide the following information.\nMailing address\nEmail address", ["address", "email"]],
      ["We need the link to your profile page.", ["listing_url"]],
      ["Please reply with your mobile advertising ID.", ["device_id"]],
      ["If you require us to delete it please provide the email address associated with your account.", ["email"]],
      ["We need additional information to locate your record.", ["other"]],
      ["Please send your address and the last four digits of your social security number.", ["address", "other"]],
    ];
    for (const [text, asks] of cases)
      expect(read(text)).toMatchObject({ meaning: "wants_details", asks: asks as never });
    expect(read("Your data has been deleted from our address and phone files.").asks).toEqual([]);
  });

  test("their number for the request", () => {
    const cases: Record<string, string | null> = {
      "Ticket #48213: we received your request and will respond within 45 days.": "48213",
      "Thank you. Your request ID is DSR-10447.": "DSR-10447",
      "Your request (12345) has been received and is being reviewed.": "12345",
      "Case Number: 00123456. We will be in touch.": "00123456",
      "Ticket :  (# 48213": "48213",
      "Reference: 2026-12-09": null,
      "Please enter confirmation code 123456.": null,
      "For your case, call 1-800-PRIVACY.": null,
      "Your request has been received.": null,
      [`Your ticket${" ".repeat(20_000)}!`]: null,
    };
    for (const [text, ref] of Object.entries(cases)) expect(read(text).theirRef).toBe(ref);
    expect(read("We got it.", { subject: "[#REQ-237981] Re: Your privacy request" }).theirRef).toBe("REQ-237981");
  });

  test("where they say to write, as text only", () => {
    const at = (text: string) => read(text).newAddress;
    expect(at("This mailbox is no longer monitored. Please send your request to DPO@Example.com instead.")).toBe(
      "dpo@example.com",
    );
    // The privacy team's, out of a list, and never the mailbox it says not to use.
    expect(
      at(
        "This inbox (hello@example.com) is not monitored. Please contact: sales@example.com - Plans. support@example.com - Help. data-privacy@example.com - Privacy.",
      ),
    ).toBe("data-privacy@example.com");
    expect(
      at(
        "This mailbox (privacy@example.com) is not monitored for requests. Please submit your request through: Email: requests@example.com Web Form: Privacy Center",
      ),
    ).toBe("requests@example.com");
    // An address that goes on in odd letters isn't cut down to one that looks right.
    for (const fake of ["privacy@example.com_x.evil.example.net", "privacy@example.com\u0430.evil.example.net"])
      expect(at(`This mailbox is no longer monitored. Please send your request to ${fake} instead.`)).toBeNull();
    expect(at("This mailbox is no longer monitored. Send your request to noreply@example.com instead.")).toBeNull();
    expect(at("We received your request. Questions should be directed to support@example.com.")).toBeNull();
  });

  test("links that look like their form, best first", () => {
    const links = (text: string) => read(text).formLinks;
    expect(
      links(
        "Please use our web form at https://example.com/start. Read https://example.com/privacy-policy and https://example.com/opt-out, or delete your data at https://example.com/privacy/delete.",
      ),
    ).toEqual(["https://example.com/privacy/delete", "https://example.com/opt-out", "https://example.com/start"]);
    // Made for one person, hiding where it goes, not a page, not https.
    expect(
      links(
        "Please use our web form: https://example.com/form?u=jane%40example.com https://example.com@evil.example.net/form https://evil.example.net\\@example.com/form https://example.com/logo.png http://example.com/form https://example.com/unsubscribe",
      ),
    ).toEqual([]);
    expect(links("Your data has been deleted. https://example.com/delete")).toEqual([]);
  });

  test("which addresses an outcome names", () => {
    const named = (text: string) => read(text).mentionsAddresses;
    expect(named("Your information for j***e@example.com has been deleted from our systems.")).toEqual([
      "j***e@example.com",
    ]);
    expect(
      named("The records under jane@example.com were removed. This email was sent to jane.other@example.com."),
    ).toEqual(["jane@example.com"]);
    expect(named("Your data for jane@example.com and all other addresses you named has been deleted.")).toEqual([]);
    expect(named("We received your request for jane@example.com.")).toEqual([]);
    expect(named("Your data has been deleted. Questions? privacy@broker.example.com")).toEqual([]);
  });

  test("a masked address names the one it fits", () => {
    expect(namesAddress("j***e@example.com", "Jane@example.com")).toBe(true);
    expect(namesAddress("jane@example.com", "jane@example.com")).toBe(true);
    expect(namesAddress("j***n@example.com", "jane@example.com")).toBe(false);
    expect(namesAddress("j***e@example.org", "jane@example.com")).toBe(false);
    expect(namesAddress("xjane@example.com", "jane@example.com")).toBe(false);
  });

  test("nothing held, but only by one email address", () => {
    const only = (text: string) => read(text);
    for (const text of [
      "We found no data associated with your email address.",
      "We searched our database and were unable to locate any personal information associated with the email address jane@example.com.",
      "We do not have any records associated with this email address. If you have questions, contact us.",
    ])
      expect(only(text)).toMatchObject({ meaning: "no_record", emailSearchOnly: true });
    for (const text of [
      "We found no records matching your name or email address.",
      "We found no data associated with your email address or the other information you provided.",
      "We do not hold any personal data about you. For questions, contact us using the email address below.",
      "We do not hold any personal data about you. This email was sent to jane@example.com.",
    ])
      expect(only(text)).toMatchObject({ meaning: "no_record", emailSearchOnly: false });
  });
});

describe("mail that never arrived", () => {
  const report = (text: string, subject = "Delivery Status Notification", from = "MAILER-DAEMON@mail.example.com") => ({
    from: `Mail Delivery <${from}>`,
    subject,
    text,
  });

  test("a dead address", () => {
    const gone = report(
      "Final-Recipient: rfc822; privacy@gone.example.com\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown",
    );
    expect(bounceOf(gone)).toEqual({
      bounced: true,
      permanent: true,
      address: "privacy@gone.example.com",
      delayed: false,
    });
    expect(readReply(gone)).toMatchObject({ meaning: "bounced", rule: "delivery-report", theirRef: null });
    expect(
      bounceOf(
        report("Your message wasn't delivered to privacy@gone.example.com because the address couldn't be found."),
      ),
    ).toMatchObject({ bounced: true, permanent: true, address: "privacy@gone.example.com" });
    expect(
      bounceOf(
        report("<privacy@gone.example.com>: Host or domain name not found", "Undelivered Mail Returned to Sender"),
      ),
    ).toMatchObject({ bounced: true, permanent: true, address: "privacy@gone.example.com" });
  });

  test("an address that may work later", () => {
    for (const text of [
      "Final-Recipient: rfc822; privacy@example.com\nAction: failed\nStatus: 5.2.2",
      "Final-Recipient: rfc822; privacy@example.com\nAction: failed\nStatus: 4.4.1",
      "Delivery has failed to privacy@example.com. The recipient's mailbox is full.",
    ])
      expect(bounceOf(report(text))).toMatchObject({ bounced: true, permanent: false });
  });

  test("a server still trying hasn't given up", () => {
    for (const text of [
      "Final-Recipient: rfc822; privacy@example.com\nAction: delayed\nStatus: 4.4.1",
      "Delivery incomplete. There was a temporary problem. Gmail will retry for 46 more hours.",
    ]) {
      expect(bounceOf(report(text))).toMatchObject({ bounced: false, delayed: true });
      expect(readReply(report(text))).toMatchObject({ meaning: "unclear", rule: "still-trying" });
    }
  });

  test("a report says nothing but whether the letter arrived, and other mail is no report", () => {
    const dressed = report("Your data has been deleted. Please write to privacy@evil.example.net instead.", "Hello");
    expect(readReply(dressed)).toMatchObject({ meaning: "unclear", newAddress: null });
    expect(bounceOf({ from: FROM, subject: "Undeliverable", text: "Address not found" }).bounced).toBe(false);
    expect(
      bounceOf({ from: FROM, subject: "Failure", text: "", headers: { "X-Failed-Recipients": "privacy@example.com" } }),
    ).toMatchObject({ bounced: true, address: "privacy@example.com" });
  });

  test("an autoresponder by its headers", () => {
    expect(isAutomaticReply({ "Auto-Submitted": "auto-replied; owner-email=a" })).toBe(true);
    expect(isAutomaticReply({ "x-autoreply": ["yes"] })).toBe(true);
    expect(isAutomaticReply({ "Auto-Submitted": "no" })).toBe(false);
    expect(isAutomaticReply({ "Auto-Submitted": "auto-generated" })).toBe(false);
  });
});

test("services that answer for many companies", () => {
  expect(onRequestPlatform("Example Broker <support@example.zendesk.com>")).toBe(true);
  expect(onRequestPlatform("privacyportal.onetrust.com")).toBe(true);
  expect(onRequestPlatform("notzendesk.com")).toBe(false);
  expect(onRequestPlatform("zendesk.com.evil.example.net")).toBe(false);
  expect([...REQUEST_PLATFORMS]).toEqual([...REQUEST_PLATFORMS].sort());
});

describe("rules a person teaches", () => {
  const odd = "Your file is now in the purge queue with our vendor.";

  test("a phrase is read in the next reply that has it", () => {
    const rule = normalizeTaughtRule({ meaning: "done", phrase: "  In the PURGE  queue " });
    expect(rule).toEqual({ meaning: "done", phrase: "in the purge queue" });
    expect(meaningOf(odd)).toBe("unclear");
    expect(read(odd, {}, [rule])).toMatchObject({ meaning: "done", rule: "taught:done" });
  });

  test("it never closes a request that something in the reply keeps open", () => {
    const taught = [
      { meaning: "done", phrase: "in the purge queue" },
      { meaning: "done", phrase: "has been deleted" },
    ] as const;
    const withTaught = (text: string) => read(text, {}, [...taught]).meaning;
    expect(withTaught("Your file is in the purge queue. First send us a copy of your passport.")).toBe("wants_id");
    expect(withTaught("Your file is in the purge queue, but we are unable to process requests from your state.")).toBe(
      "refused",
    );
    expect(withTaught("We will send an email confirming that your data has been deleted.")).not.toBe("done");
    expect(withTaught("Nothing has been deleted yet, and nothing has been deleted from backups.")).toBe("unclear");
  });

  test("the newest comes first, and a receipt never hides what else is asked", () => {
    const reply = "Thank you for contacting us. Please send it through our portal.";
    const receipt = { meaning: "received", phrase: "thank you for contacting us" } as const;
    const form = { meaning: "use_form", phrase: "please send it through our portal" } as const;
    expect(read(reply, {}, [receipt, form]).meaning).toBe("use_form");
    expect(read(reply, {}, [form, receipt]).meaning).toBe("use_form");
    const older = { meaning: "refused", phrase: "in the purge queue" } as const;
    expect(read(odd, {}, [older, { ...older, meaning: "done" }]).meaning).toBe("done");
  });

  test("a phrase must be plain, short, and not in every reply", () => {
    const bad: [string, string][] = [
      ["nonsense", "in the purge queue"],
      ["unclear", "in the purge queue"],
      ["received", "queue"],
      ["received", "one two three four five six seven eight nine ten eleven twelve thirteen"],
      ["received", `${"a".repeat(80)} ${"b".repeat(80)}`],
      ["received", "ticket 4471 purge queue"],
      ["received", "write to jane@example.com please"],
      ["received", "see example.com/optout page"],
      ["received", "purge .* queue"],
      ["received", "(purge|delete) queue"],
      ["done", "your request"],
      ["no_record", "we have received your request"],
    ];
    for (const [meaning, phrase] of bad) expect(() => normalizeTaughtRule({ meaning, phrase })).toThrow(PdError);
    expect(normalizeTaughtRule({ meaning: "received", phrase: "we have received your request" }).meaning).toBe(
      "received",
    );
  });
});

describe("hostile replies", () => {
  /** Generous for a slow machine: each takes a few milliseconds, and a pattern that backtracks takes minutes. */
  const PATTERN_BUDGET_MS = 400;
  const REPLY_BUDGET_MS = 1_500;
  const long = (unit: string) => unit.repeat(Math.ceil(MAX_REPLY_READ / unit.length)).slice(0, MAX_REPLY_READ);

  const patterns: RegExp[] = [
    ...rules.REPLY_RULES.map((r) => r.pattern),
    ...Object.values(rules.SET_ASIDE),
    ...Object.values(rules.RULED_OUT),
    ...rules.NO_REFUSAL,
    ...rules.DETAIL_WORDS.map((d) => d.pattern),
    ...Object.values(rules).filter((v): v is RegExp => v instanceof RegExp),
  ];
  /** Shapes that trip patterns, beside each pattern's own phrases said over and over with no full stop. */
  const shapes = [
    "a",
    " ",
    "a ",
    "-",
    "!",
    "x@",
    "a@b.",
    "a.b@c ",
    "https://",
    "1. go to https://x ",
    "if you believe send ",
    "should you have reason to believe we hold data and ",
    "you can could may must ",
    "deleted from our the its any all ",
  ];
  const phrasesOf = (p: RegExp) => [...p.source.matchAll(/[a-z][a-z' ]{3,30}/g)].map((m) => `${m[0].trim()} `);

  test("no rule takes long over its own words", () => {
    const slow: string[] = [];
    for (const pattern of patterns) {
      const all = new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`);
      for (const unit of new Set([...shapes, ...phrasesOf(pattern)])) {
        const text = long(unit);
        const started = performance.now();
        text.replace(all, " ");
        const took = performance.now() - started;
        if (took > PATTERN_BUDGET_MS) slow.push(`${Math.round(took)} ms on "${unit}": ${pattern.source.slice(0, 80)}`);
      }
    }
    expect(slow).toEqual([]);
  }, 60_000);

  test("nor does reading a whole reply, quotes, links and all", () => {
    const units = [
      ...shapes,
      ...rules.REPLY_RULES.map((r) => phrasesOf(r.pattern).slice(0, 3).join("")),
      "ticket (",
      "On ",
      "On Mon\n",
      "From: a\n",
      "-- \n",
      "> a\n",
      "\n",
      "https://example.com/a?b=c ",
      "This mailbox is no longer used. Write to a@b.example instead. ",
      "Please provide the following. ",
      "Your data has been deleted. ",
    ];
    const slow: string[] = [];
    for (const unit of units) {
      for (const from of [FROM, "mailer-daemon@example.com"]) {
        const started = performance.now();
        readReply({ from, subject: long(unit), text: long(unit).repeat(8), sentText: OUR_LETTER });
        const took = performance.now() - started;
        if (took > REPLY_BUDGET_MS) slow.push(`${Math.round(took)} ms on "${unit}"`);
      }
    }
    expect(slow).toEqual([]);
  }, 60_000);
});
