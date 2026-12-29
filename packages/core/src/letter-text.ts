/**
 * The words of every letter the app sends for a person, in their own voice.
 * Pure functions: letters.ts and follow-ups.ts decide who gets which, and when.
 *
 * A letter claims a legal right only through `legal`, which is there only for
 * people whose state has a law that reaches the company (legalFor in
 * optouts.ts). Everyone else asks under the company's own policy.
 *
 * Some wording started from f-ck_data_brokers (MIT), see THIRD_PARTY_NOTICES.md.
 */

import { z } from "zod";
import nativeLetters from "../data/letters-native.json";

export interface Letter {
  subject: string;
  text: string;
}

/** What a letter gives so records can be found: a label and one or more values. */
export type LetterFields = Record<string, string | string[]>;

export interface LetterFacts {
  /** The company, and any others the letter covers at the same address. */
  company: string;
  also?: string[];
  fields: LetterFields;
  legal?: { law: string; reason: string };
  /** Printed in every letter, so a reply finds its case. */
  ref?: string;
  /** A subject line the company asks for. */
  subject?: string;
}

const LABELS: Record<string, string> = {
  name: "Name",
  alias: "Other names",
  address: "Address",
  city: "City",
  dob: "Date of birth",
  phone: "Phone",
  email: "Email",
  relative: "Relatives",
  listing_url: "The listing",
  optout_email: "Reply to",
};

const FIRST_SUBJECT = "Privacy request: delete my data and stop selling it";
const REPLY_PREFIX = /^re:/i;

const nameOf = (fields: LetterFields) => (typeof fields.name === "string" ? fields.name : "");
const paragraphs = (parts: (string | undefined | false)[]) => parts.filter(Boolean).join("\n\n");
const list = (items: string[]) =>
  items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
const refLine = (ref: string | undefined) => ref && `My reference for this request is ${ref}.`;

export const replySubject = (subject: string) => (REPLY_PREFIX.test(subject) ? subject : `Re: ${subject}`);

const detailLines = (fields: LetterFields) =>
  Object.entries(fields)
    .filter(([k, v]) => k !== "optout_email" && v.length > 0)
    .map(([k, v]) => `- ${LABELS[k] ?? k}: ${Array.isArray(v) ? v.join("; ") : v}`)
    .join("\n");

/** The first letter: who the person is (only what's needed to find them), what they ask, and on what basis. */
export function firstLetter(f: LetterFacts): Letter {
  const name = nameOf(f.fields);
  const also = f.also?.length ? ` This letter is also for ${list(f.also)}, which use the same address.` : "";
  return {
    subject: `${f.subject ?? FIRST_SUBJECT}${f.ref ? ` [${f.ref}]` : ""}`,
    text: paragraphs([
      "Hello,",
      `${name ? `My name is ${name}. ` : ""}This is my own request about my own personal information, for the privacy contact at ${f.company.replace(/\.$/, "")}.${also}`,
      f.legal
        ? f.legal.reason
        : "I'm asking you to delete the personal information you hold about me, and to stop selling, sharing and showing it. Please do this under your own privacy and opt-out policy.",
      "This covers every record you have about me, not only one listing. Please keep nothing except what you need to make sure my information isn't collected or listed again.",
      `To find my records:\n${detailLines(f.fields)}`,
      "Other people may share my name, so please change only records that match these details. Please use the details for this request and nothing else.",
      "Please reply to this address with what you did and when, or with the reason you won't. If you have no records about me, a short reply saying so settles it.",
      refLine(f.ref),
      `Thank you,\n${name}`,
    ]),
  };
}

/** The words of a first letter in another language (data/letters-native.json). */
const nativeWordsSchema = z.strictObject({
  subject: z.string(),
  greeting: z.string(),
  request: z.array(z.string()).min(1),
  /** The request under a place's own law, by its code or EEA (places.ts). */
  byPlace: z.record(z.string(), z.array(z.string()).min(1)),
  find: z.string(),
  labels: z.record(z.string(), z.string()),
  answer: z.string(),
  ref: z.string(),
  closing: z.string(),
});
const NATIVE = z.record(z.string(), nativeWordsSchema).parse(nativeLetters);
export const NATIVE_LANGUAGES = Object.keys(NATIVE);

/** The first letter in a company's own language, with the English one under it. */
export function nativeFirstLetter(f: LetterFacts, language: string, places: string[]): Letter {
  const english = firstLetter(f);
  const words = NATIVE[language];
  if (!words) return english;
  const request = places.map((p) => words.byPlace[p]).find(Boolean) ?? words.request;
  const details = Object.entries(f.fields)
    .filter(([k, v]) => words.labels[k] && v.length > 0)
    .map(([k, v]) => `- ${words.labels[k]}: ${Array.isArray(v) ? v.join("; ") : v}`)
    .join("\n");
  return {
    subject: `${f.subject ?? words.subject}${f.ref ? ` [${f.ref}]` : ""}`,
    text: paragraphs([
      words.greeting,
      ...request,
      `${words.find}\n${details}`,
      words.answer,
      f.ref && `${words.ref}: ${f.ref}`,
      `${words.closing}\n${nameOf(f.fields)}`,
      "In English:",
      english.text,
    ]),
  };
}

/** Everything a follow-up letter needs about the first one. */
export interface FollowUp {
  subject: string;
  /** The day the first letter went, like 2026-12-29. */
  sentOn: string;
  ref: string;
  name: string;
}

const about = (f: FollowUp) => `This is about my privacy request ${f.ref} of ${f.sentOn}.`;
const followUp = (f: FollowUp, ...body: (string | undefined | false)[]): Letter => ({
  subject: replySubject(f.subject),
  text: paragraphs(["Hello,", about(f), ...body, `Thank you,\n${f.name}`]),
});

export const reminderLetter = (f: FollowUp, days: number, acknowledged: boolean) =>
  followUp(
    f,
    `I sent it ${days} days ago${acknowledged ? ", and you haven't told me yet that it's done." : " and haven't had an answer."}`,
    "Please delete my information and stop selling and sharing it now, and tell me what you did and when. If you won't do part of it, please say which part and why. If you have no records that match my details, a short reply saying so settles it.",
  );

/** Only for people whose state has a regulator to complain to (enforcementOf). */
export const finalNotice = (f: FollowUp, regulator: string, by: string, refused: boolean) =>
  followUp(
    f,
    refused ? "You've declined it more than once." : "I've written before and still have no answer.",
    `I'd like to settle this with you directly. Please act on my request by ${by}, or tell me by then how I can confirm it by email.`,
    `If it's still not done after that, I may complain to ${regulator} and include my letters and your replies.`,
    "If you have no records that match my details, a short reply saying so settles this.",
  );

/** Answers to what companies ask for or object to. Each goes once per request. */
export const ANSWERS = {
  wants_id:
    "You asked for a copy of my ID. I'd rather not send one, since it would give you more about me than you have. Please confirm this request from the details I gave and what you already hold. At the least, please treat it as a request to stop selling, sharing and showing my information, which gives nothing about me to anyone. If you can't act without an ID, please tell me which rule requires it.",
  wants_details:
    "You asked for more details about me. Please use the ones in my first letter and what you already hold. If those find nothing, please tell me so and that settles it.",
  use_form:
    "You asked me to use your web form. Please take this letter as my request, since it has everything the form would ask. If you only accept your form, please tell me why.",
  form_broken:
    "I tried your form or link and it didn't work for me. Please carry out my request from this letter, or tell me how to finish it by email.",
  refused:
    "You declined my request. Please at least stop selling, sharing and showing the information that matches my details. If you won't do that either, please tell me which rule or policy that rests on.",
  search_again:
    "You said you found nothing under one email address. My letter also gave my name and the other details, so please search by those too and act on any record that matches. If you already did, or still find nothing, a short reply saying so settles it.",
} as const;
export type AnswerKind = keyof typeof ANSWERS;

export const answerLetter = (f: FollowUp, kind: AnswerKind) => followUp(f, ANSWERS[kind]);

/** Gives what they asked for, when the setup choice allows it. */
export const detailsLetter = (f: FollowUp, fields: LetterFields) =>
  followUp(
    f,
    `Here is what you asked for:\n${detailLines(fields)}`,
    "Please use it only to find my records for this request, then delete it with the rest.",
  );

export const idLetter = (f: FollowUp) =>
  followUp(
    f,
    "I've attached a copy of my ID with everything but my name and photo covered. Please use it only to confirm this request, then delete it.",
  );

/** They confirmed for some of the addresses in the first letter and left others out. */
export const partialLetter = (f: FollowUp, missing: string[]) =>
  followUp(
    f,
    `Your answer names some of the email addresses I gave you, but not ${list(missing)}. My request covers every one of them. Please do the same for ${missing.length === 1 ? "that address" : "those"} and tell me, or tell me you have nothing under ${missing.length === 1 ? "it" : "them"}.`,
  );

/** To a carrier or platform the person has an account with: `body` limits it to selling and marketing (once-steps.ts). */
export const accountLetter = (f: LetterFacts, body: string): Letter => ({
  subject: `${f.subject ?? "Privacy request: stop selling and sharing my data"}${f.ref ? ` [${f.ref}]` : ""}`,
  text: paragraphs([
    "Hello,",
    body,
    `To find my account:\n${detailLines(f.fields)}`,
    "Please use these details for this request and nothing else, and reply to this address with what you did and when.",
    refLine(f.ref),
    `Thank you,\n${nameOf(f.fields)}`,
  ]),
});
