// Adapted from f-ck_data_brokers (MIT), see THIRD_PARTY_NOTICES.md

/**
 * The rules `reply-reader.ts` reads a company's answer with. These
 * read English; reply-languages.ts reads the few answers that matter most in others.
 *
 * Every pattern is matched against the reply on one line, in lower case, with
 * plain quote marks. The rules are checked in order and the first match wins,
 * so their order is part of what they say: a stated deletion, then what the
 * company still wants, then "nothing held", then weaker words.
 *
 * Replies are untrusted. Every open-ended reach stops at the end of its
 * sentence or after a fixed number of characters, so a crafted reply can't
 * keep a pattern busy. Keep it that way: a test times each one.
 */

export const REPLY_MEANINGS = [
  "done",
  "suppressed",
  "no_record",
  "received",
  "wants_id",
  "wants_details",
  "use_form",
  "click_link",
  "refused",
  "bounced",
  "moved",
  "unclear",
] as const;
export type ReplyMeaning = (typeof REPLY_MEANINGS)[number];
/** What a rule can say. "Unclear" is what's left when none matches. */
export type RuleMeaning = Exclude<ReplyMeaning, "unclear">;
export const RULE_MEANINGS = REPLY_MEANINGS.filter((m): m is RuleMeaning => m !== "unclear");

/** Meanings that end a request. A wrong one costs far more than an "unclear", so they give way to any doubt. */
export const CLOSING: readonly ReplyMeaning[] = ["done", "suppressed", "no_record"];
/** Meanings where the company still wants something, or never got the letter. */
export const HOLDS_OPEN: readonly ReplyMeaning[] = [
  "bounced",
  "click_link",
  "wants_id",
  "wants_details",
  "moved",
  "use_form",
  "refused",
];

export interface BuiltInRule {
  /** Stable, and safe to log: it never holds any of the mail's text. */
  id: string;
  meaning: RuleMeaning;
  pattern: RegExp;
  /** Says a request is finished and not what became of the data, so anything else the reply says about that wins over it. */
  weak?: boolean;
}

/**
 * A pattern written over several lines: line breaks and the indentation after
 * them are not part of it, so a space at either end of a line is `\x20`.
 */
const rx = (strings: TemplateStringsArray, ...parts: (string | RegExp)[]) =>
  new RegExp(String.raw(strings, ...parts.map((p) => (typeof p === "string" ? p : p.source))).replace(/\n\s*/g, ""));
/** The same, for a piece of a larger pattern. */
const piece = (strings: TemplateStringsArray, ...parts: (string | RegExp)[]) => rx(strings, ...parts).source;

const weakRule = (id: string, meaning: RuleMeaning, pattern: RegExp): BuiltInRule => ({
  id,
  meaning,
  pattern,
  weak: true,
});
const rule = (id: string, meaning: RuleMeaning, pattern: RegExp): BuiltInRule => ({ id, meaning, pattern });

/* Shared pieces --------------------------------------------------------------- */

/** The sentence ends here. "Not in our database, so we cannot verify you" goes on to say something else. */
const SENTENCE_END = piece`(?= *(?:[.!?;]|$))`;
const STATEMENT_END = piece`(?= *(?:[.!;]|$))`;
const STARTS_SENTENCE = piece`(?:^|(?<=[.!?;:] ))`;
const STARTS_CLAUSE = piece`(?:^|(?<=[.!?;:,] ))`;
const OUR_SYSTEMS = piece`our (?:systems?|records|databases?|files)`;
const THEIR_SYSTEMS = piece`(?:our|its|their) (?:systems?|records|databases?|files)`;
const NOW = piece`(?:now |since |already )?`;
/** Words for asking someone to act. */
const REQUESTS = piece`(?:requests?|submissions?|inquir(?:y|ies)|enquir(?:y|ies)|applications?|demands?)`;
const ANY_REQUEST = piece`(?:your|the|this|that|such|any|all)(?: [\w'-]+){0,3}? ${REQUESTS}`;
/** "This request", "your privacy request". */
const A_REQUEST = piece`(?:this |your |the )?(?:(?:privacy|deletion|removal|erasure|data) )?request`;

/* Opted out, which is not the same as deleted ----------------------------------- */

const OPT_OUT_LIST = piece`(?:internal |global |permanent )?(?:suppression|opt[- ]?out) list`;
const NOT_CONDITIONAL = ["if", "once", "when", "after", "until", "unless", "that", "whether"]
  .map((word) => String.raw`(?<!\b${word} )`)
  .join("");
const SALE_REQUEST = piece`do[- ]not[- ](?:sell|share)(?: or (?:sell|share))?(?: my personal information)? request`;

/** They stopped sharing or selling the data. They may still hold it. */
const SUPPRESSION = rx`
  \b(?:
  your (?:personal )?(?:data|information|listing|record|profile) (?:has been|was|is now) blocked from (?:future |further )?sharing
  |(?:has|have) (?:now |since |already )?been (?:successfully )?(?:suppressed|opted[- ]out)
  |(?:was|were|is now|are now) (?:suppressed|opted[- ]out)
  |we(?: have|'ve)? (?:now |already )?(?:suppressed|opted you out)
  |(?:opt[- ]?out|do[- ]not[- ](?:sell|share)) request (?:has been|was) (?:processed|completed)
  |we (?:have )?(?:processed|completed) your do[- ]not[- ](?:sell|share) request
  |request types? (?:that )?we (?:have )?(?:processed|completed|fulfilled): (?:1[.)] )?do not (?:sell|share) my personal information${SENTENCE_END}
  |${SALE_REQUEST}(?: (?:at|with|to|for) [\w.&-]{1,40}(?: [\w.&-]{1,40}){0,3}?)? (?:was|has been|is) resolved${SENTENCE_END}
  |\bresolved your ${SALE_REQUEST}${SENTENCE_END}
  |(?:has|have) (?:now |already )?been (?:placed on|added to) (?:our|the|its|their) ${OPT_OUT_LIST}
  |successfully opted[- ]out
  |(?:^|(?<=[.!;] ))(?:your )?opt[- ]?out (?:is |was )?(?:successful|completed?|success)(?=[.!;]|$)
  |(?:we(?: have|'ve)?|and(?: have)?) (?:now |also )?added (?:you|your|this|the|them|their)\b[^.!?;]{0,60}? to (?:our|the|its) ${OPT_OUT_LIST}
  |(?:is|are) suppressed (?:in|from) (?:our|its|their|all)\b
  |we (?:have )?(?:processed|completed|honou?red) your request to opt[- ]?out of (?:the )?(?:sale|sharing)\b
  |${NOT_CONDITIONAL}you(?: have|'ve) (?:now |successfully )?opted[- ]?out of (?:the )?(?:sale|sharing)\b
  |we(?: have|'ve)?,?(?: (?:however|also|now|already|since),?)? stopped (?:selling|sharing)(?: (?:or|and) (?:selling|sharing))?\x20
  (?:your (?:personal )?(?:information|data)|the personal (?:information|data) (?:in our records )?(?:that matches|matching|associated with|about) (?:you|your|this|the))
  )\b`;

/* Asking for more details ---------------------------------------------------------- */

const MORE = piece`(?:additional|more|further) (?:information|details|identifiers)`;
const GIVE = piece`(?:provid(?:e|ing)|send(?:ing)?|suppl(?:y|ying)|submit(?:ting)?|giv(?:e|ing)|shar(?:e|ing)|forward(?:ing)?|furnish(?:ing)?|reply|respond|let us (?:have|know)|tell us|specify)`;
/** The words between who asks and what for. "We need more time, and more information will follow" asks for nothing. */
const THEN = piece`(?:(?!\b(?:time|days|weeks|hours)\b)[^.!?;,]){0,60}?`;

const ASKS_FOR_MORE = rx`
  \b(?:please|kindly|(?:could|can|would|will) you)\b[^.!?;]{0,40}?\b${GIVE}\b[^.!?;]{0,60}?\b${MORE}\b
  |\byou (?:(?:can|could|may|must|should|will|would|have to|need to|will need to|are (?:asked|required) to) ){0,4}${GIVE}\b[^.!?;]{0,60}?\b${MORE}\b
  |\b(?:we|i)(?: (?:will|would|may|might|must|do|did|still|also|now|first|just|kindly|respectfully|are|were|have|had)){0,6}
  \x20(?:need(?:ed)?|requir(?:e|ed|ing)|request(?:ed|ing)?|ask(?:ed|ing)?)\b${THEN}\b${MORE}\b
  |\b(?:needs|requires)\b${THEN}\b${MORE}\b
  |\b${MORE}\b[^.!?;]{0,60}?\b(?:(?:is|are|was|were|will be|would be|may be|remains?) (?:still |also |now )?(?:required|needed|necessary|requested)\b
  |(?:required|needed|requested)(?= *(?:[.!?;:]|$)))
  |\b${MORE} (?:(?:that )?we (?:have |had )?(?:requested|asked for|need|require)|from you)\b
  |\bwithout (?:any |the |this |that |such )?${MORE}\b
  |\b${MORE}\b[^.!?;]{0,40}?\b(?:and|then) (?:please )?(?:reply|respond|send|provide|return)\b
  |(?<!\byour )\brequest for ${MORE}\b`;

/** The direction matters: "we need" and "you provide" ask for details, "you need" and "we provide" offer them. */
const NEEDS_MORE = rx`
  (?:\b(?:we|i)(?: will|'ll)? (?:need|require|request)
  |\bwe are (?:requesting|asking for)
  |(?:^|(?<=[.!?;:,] )|\b(?:please|kindly|you(?: must| need to| have to)?) )(?:provide|send|give|share|submit|reply with|respond with))
  \x20(?:us (?:with )?)?(?:a few |some |any |the following )?${MORE}\b
  |\b${MORE} (?:is|are) (?:needed|required|necessary)\b
  |\b(?:previous|prior|earlier) request for ${MORE}\b[^.!?;]{0,60}\b(?:not|never) answered\b
  |${ASKS_FOR_MORE}`;

const WE_NEED = piece`\bwe(?:'ll)?(?: (?:will|do|also|still|just|now|first)){0,2} (?:need|require)`;
/** A named detail, asked for outright. */
const NAMED_DETAIL = rx`
  (?:${STARTS_CLAUSE}|\b(?:please|kindly) )(?:provide|send|include|share|submit|reply with|respond with)(?: us)?(?: with)? (?:your|any|the|a)\b[^.!?]{0,80}?\b(?:date of birth|(?<!e-?mail )address(?:es)?|phone|full name|age|zip(?: code)?|post ?code|postal code)\b
  |\b(?:please|kindly|need you to|must|have to) (?:send|provide|share|include|give|submit|reply with|respond with)(?: us)?(?: with)? (?:the|a|any|your) (?:[\w-]+ ){0,2}?(?:links?|urls?) (?:to|of|for) (?:your|the|each|any|every) (?:[\w-]+ ){0,2}?(?:profiles?|listings?|records?|pages?)\b
  |\b(?:insufficient|not (?:have )?(?:sufficient|enough)|(?:do|does) not have (?:sufficient|enough)) information\b
  |\b(?:due to|because of|owing to) (?:a |the )?lack of (?:accurate |sufficient |complete |valid |correct )?(?:postal |address |contact |identifying |personal )?(?:information|details)\b
  |\b(?:please (?:provide|reply with|send)|and reply with your)\b[^.!?]{0,80}\b(?:date of birth|address|phone|full name)\b
  |${WE_NEED} (?:your|the|you to provide)\b[^.!?]{0,40}?\b(?:date of birth|address|phone|full name)\b
  |${WE_NEED} an? (?:(?:full|complete|current|valid|physical) ){0,2}(?:(?:mailing|postal|street|home|e-?mail) address|phone number|date of birth)\b
  |\bthe (?:(?:one|single|only) )?(?:(?:further|additional|more|other) )?detail (?:that )?we (?:(?:will|still|also|just) )?(?:need|require) (?:is|would be)\b[^.!?]{0,60}\b(?:address|postcode|postal code|date of birth|phone|full name|e-?mail)\b
  |\b(?:need|have) to (?:gather|collect|obtain) (?:a few |some )?(?:extra|additional|more|further) details\b
  |\bplease (?:respond|reply) with the (?:following )?(?:information|details)\b
  |${WE_NEED} (?:the|a|your) (?:link|url) (?:to|of|for) (?:your|the) (?:[\w-]+ ){0,2}?(?:profile|listing)\b
  |\bplease (?:reply|respond)(?: to this e-?mail)? with (?:the following\b[^.!?;]{0,80}?\b(?:profile |listing )(?:url|link)\b|your (?:mobile )?(?:device|advertising) (?:id|identifier)\b)
  |\bplease (?:provide|send|give)(?: us)? the (?:following (?:information|details)|(?:information|details) below)\b`;

const POSTAL_DETAIL = rx`
  \b(?:(?:would you mind|could you|please|kindly)(?: please)? (?:provid(?:e|ing)(?: us with)?|send(?:ing)?(?: us)?|confirm(?:ing)?) (?:the |your )?
  |we (?:will )?(?:need|require) your )[^.!?;]{0,70}\b(?:post ?code|postal address)\b`;

/* Nothing held ---------------------------------------------------------------------- */

/** A search that lacks something ("without your address we cannot locate a record") found nothing out. */
const LACKING = piece`(?![^.!?;]{0,300}\b(?:without|unless|until|because|since|as|if|so|therefore|only|based|yet|still)\b)`;
/** Read only where the reply asks no question and asks for nothing. */
const NOTHING_LOCATED = rx`
  ^(?!.*\?)(?!.*\b(?:please|kindly|you (?:must|need to|will need to|have to)) (?:\w+ )?(?:provide|send|supply|share|give|reply|respond|confirm|verify|submit|complete|resubmit)\b)
  (?:.*?[.!?;] )??${LACKING}[^.!?;]{0,160}?
  (?:\b(?:we|i) (?:cannot|can not|can't) (?:locate|find) (?:a|any) (?:matching )?(?:personal )?(?:records?|data|information|match)
  |\b(?:we|i|but|and) do not have (?:these|those|your) (?:personal )?(?:details|data|information|records?) (?:in|on|within) ${OUR_SYSTEMS}
  |\b(?:we|i) have not been able to (?:locate|find|identify)(?: or (?:locate|find|identify|verify))? any personal(?:ly identifiable)? (?:information|data) (?:associated with|relating to|about|on) you)
  (?: (?:in|on|within) ${THEIR_SYSTEMS})?${STATEMENT_END}`;

/** Nothing about you, to the end of the sentence. A narrower search, or one still going, settles nothing. */
const HOLDS_NOTHING = rx`
  \b(?:we )?do not hold (?:you|your personal data) on our database${SENTENCE_END}
  |\b(?:do|does) not (?:have|hold) any (?:matching (?:records?|data|information)|personal (?:records?|data|information) (?:about|on|for|relating to) you)${SENTENCE_END}
  |\b(?:am|was|been) unable to (?:locate|find) any (?:matching )?(?:personal )?(?:records?|data|information)\b(?: to erase| (?:matching|relating to) (?:your details|the details provided))?${SENTENCE_END}
  |\bthere is no (?:personal )?(?:data|information) (?:stored|held)(?: (?:about|on|for|relating to) you)?${STATEMENT_END}
  |\bno evidence of (?:pii|personal data) (?:data )?processing based on the information supplied\b
  |\bwe (?:were|are|have been) unable to (?:accurately|positively|successfully) (?:locate|find) (?:a|any) matching (?:personal )?(?:records?|data|information)(?: (?:in|on|within) ${THEIR_SYSTEMS})?${SENTENCE_END}`;

/**
 * A search that came back empty. It's about the person, not the letter: "no
 * information about your request yet" leaves the request open.
 */
const SEARCH_EMPTY = rx`
  \b(?:found no|did not (?:locate|find)|(?:were|are|was|is|am) unable to (?:locate|find)|could not (?:find|locate)|no records? (?:matching|found|were found|was found))\b[^.!?]{0,120}\b(?:records?|information|data|match)
  |\b(?:have|has|hold|holds) no (?:personal )?(?:records?|data|information)\b
  |\b(?:provided|returned|produced) no (?:results|matches)\b
  |\bnot (?:found|located) (?:in|on|within) our (?:systems?|records|databases?|files|platforms?|(?:web)?sites?|services?)\b
  |\bnothing (?:matched|was found)\b
  |\b(?:(?:do|does) not|don'?t|doesn'?t) (?:have|hold) (?:any )?(?:of your )?(?:records?|data|(?:personal )?information)\b[^.!?]{0,60}\b(?:about|on|for|matching|associated)\b(?!\s+(?:your|the|this|that) (?:request|enquiry|inquiry|ticket)\b)(?![^.!?]{0,300}\byet\b)
  |\b(?:do|does) not (?:currently )?(?:have|hold|store|possess) any (?:personal )?(?:data|information|records?) (?:matching|associated with|relating to|concerning|about) (?:you|the (?:identifiers|details|information|name|e-?mail address(?:es)?) you (?:provided|gave|sent|supplied))
  (?: (?:in|on|within) ${THEIR_SYSTEMS}| under (?:these|those|the (?:provided|given)) (?:identifiers|details))?(?: \([^().!?]{1,40}\))?${SENTENCE_END}
  |\bwe do not (?:have|hold|store) any of your (?:personal )?(?:data|information|records?)(?: (?:in|on|within) ${OUR_SYSTEMS})?${STATEMENT_END}
  |\b(?:your e-?mail address(?:es)?|the (?:information|data|details|identifiers?) (?:that )?(?:you (?:have )?(?:provided|gave|given|sent|supplied|mentioned)|(?:mentioned|provided|given|contained|included|listed) in your (?:message|e-?mail|letter|request)))
  \x20(?:can ?not|can't|could not|couldn't) be (?:found|located) (?:in|on|within) ${OUR_SYSTEMS}${STATEMENT_END}
  |\b(?:do|does) not (?:have|hold|store) any (?:personal )?data(?: records?)? in this (?:regard|respect)\b(?![^.!?]{0,300}\byet\b)
  |\b(?:do|does) not (?:have|hold) (?:a|any) record of (?:the |this )?(?:consumer|individual|person|data subject)\b(?!'|\s+requests?\b)
  |\b(?:we|i|our [\w-]+) did not identify any (?:personal )?(?:data|information|records?)\b(?!\s+yet\b)
  |\b(?:do|does|did) not contain (?:any )?(?:personal )?(?:data|information|records?) (?:attached to|matching|associated with|linked to|connected to)\b
  |\b(?:e-?mail(?: address)?|address|name|data|information|details|records?|profile)\b[^.!?]{0,60}?\b(?:does|do) not exist in ${OUR_SYSTEMS}\b
  |(?<!\bif you )(?<!\bif we )\b(?:do not|don'?t|did not|didn'?t) (?:see|find|locate) any (?:records?|data|information|profiles?)\b`;

const KEPT = piece`(?:stored|held|processed|used|kept|retained|maintained)`;
const WHAT_YOU_GAVE = piece`(?:identifiers|details|information|name|e-?mail address(?:es)?|data)`;
/** "No personal data associated with the details you provided is stored": the noun first, and the search named. */
const NO_DATA_NAMED = rx`
  \bno (?:personal )?(?:data|information|records?) (?:was |were )?(?:found|located|identified)(?: (?:in|on|within) ${THEIR_SYSTEMS})? (?:based on|for|matching|associated with) (?:the |your )?${WHAT_YOU_GAVE} (?:you )?(?:provided|gave|supplied|sent)\b
  |\bno (?:personal )?(?:data|information|records?) (?:associated with|relating to|related to|matching|linked to) (?:the |your )?${WHAT_YOU_GAVE}
  (?: (?:that )?(?:you (?:have )?)?(?:provided|gave|supplied|sent))? (?:is|are|was|were) (?:currently |presently )?${KEPT}(?:(?:, (?:(?:or|and) )?| (?:or|and) )${KEPT}){0,8}
  (?: by (?:us|(?:the|our) (?:company|organi[sz]ation)(?: (?!(?:for|after|before|beyond|but|except|in|longer|only|other|outside|than|unless|with|without)\b)[\w&'-]+){0,5}))?
  (?: (?:in|on|within) ${THEIR_SYSTEMS})?(?= *(?:[.!?;]|$)|,? and (?:no|we|your|there)\b)`;

/** No report or record about you, or none that what you gave them could find. "Any records of your request" is the letter. */
const NO_RECORD_KEPT = rx`
  \b(?:do|does) not (?:currently )?(?:maintain|keep|have|hold) any (?:consumer )?(?:reports?|records?|files?|profiles?) (?:related to|relating to|about|on|concerning) you
  (?: or (?:that )?(?:includes?|contains?) (?:any of )?your (?:personal )?(?:data|information))?${SENTENCE_END}
  |\b(?:do|does) not (?![^.!?;]{0,300}?\b(?:yet|so far|still)\b)(?:have|hold|maintain) (?:a|any) (?:[\w-]+ ){0,2}?records? that (?:can|could) be (?:located|found|identified|matched)\b
  [^.!?;]{0,120}?\b(?:using|with|from|based on) (?:the|your) (?:personal )?(?:identifiers|details|information) (?:you )?(?:provided|gave|supplied|sent)\b
  |(?<!\bif )\byour (?:personal )?(?:information|data|details|records?) (?:is|are) not (?:held |stored )?(?:in|on|within) ${OUR_SYSTEMS}${SENTENCE_END}
  |\bno (?:personal )?(?:data|information|records?) (?:is |are )?(?:stored|held|kept) (?:in|on|within|by) [^.!?;]{1,60}? (?:with|for|under|matching|associated with) (?:the|your)\x20
  (?:e-?mail address(?:es)?|identifiers|details|information|name)(?: (?:you )?(?:provided|gave|supplied|sent))?${SENTENCE_END}
  |\b(?:do|does|did) not (?:correspond|match) (?:to |with )?any (?:of our )?(?:records?|data|entries|profiles?) (?:in|on|within) ${OUR_SYSTEMS}${SENTENCE_END}`;

const OWNS = piece`(?:owns?|controls?|(?:has|have) access to|possess(?:es)?)`;
/** The company gave up its databases, or stopped trading data and kept none. "We will no longer own" hasn't happened. */
const GAVE_UP_DATA = rx`
  (?<!\bwill )(?<!'ll )\bno longer ${OWNS}(?:,? (?:or |and )?${OWNS}){0,6},? (?:the|its|our|any|these|those)\x20
  (?:(?:prior|former|previous|legacy|old|consumer|marketing|mailing) ){0,2}(?:databases?|data ?bases|data ?sets?|data assets|(?:mailing|marketing|consumer|data) lists)\b
  |(?<!\bnot )(?<!'t )\b(?:ceased|stopped|discontinued)\b[^.!?;]{0,60}?\bdata brok(?:er|ers|ing|erage)\b[^.!?;]{0,120}?
  (?<!\bwill )(?<!'ll )\bno longer (?:possess(?:es)?|holds?|ha(?:s|ve)|maintains?|retains?|keeps?|owns?) (?:any )?
  (?:personal (?:data|information)|(?:consumer |individual )?(?:data|records|information) (?:about|on|relating to|from|associated with|collected))\b`;

/* The rules --------------------------------------------------------------------------- */

/** The local part of a mailbox meant for privacy requests, when a reply lists one per team. */
export const PRIVACY_INBOX = piece`(?:privacy|dpo|gdpr|ccpa|dsar|dsr|data[._-]?(?:protection|privacy|requests?)|opt-?out|removals?)[\w.+-]{0,64}@`;

export const REPLY_RULES: readonly BuiltInRule[] = [
  rule(
    "undeliverable",
    "bounced",
    rx`\b(?:undeliverable|delivery (?:status notification|has failed|failed|incomplete)|could ?n[o']t be delivered|undelivered mail returned|failed permanently|host or domain name not found|address (?:not found|couldn'?t be found)|mailbox (?:unavailable|not found|is full)|user unknown|no such (?:user|recipient|address)|recipient address rejected|mailer-daemon)\b`,
  ),
  // A deletion they state. "Processed" and "completed" say less and are read further down, after the demands.
  rule(
    "deletion-stated",
    "done",
    rx`
      \b(?:has|have) ${NOW}been (?:deleted|removed|erased)\b
      |\b(?:we have|we've) ${NOW}(?:deleted|removed|erased)\b
      |\bwe (?:deleted|removed|erased)\b
      |\b(?:was|were) (?:deleted|removed|erased)\b
      |\bsuccessfully (?:deleted|removed)\b
      |\byour (?:personal )?(?:information|data|records?) (?:has|have) been (?:successfully )?expunged\b
      |(?<!\byou )(?<!\bmay )(?<!\bmight )(?<!\bcould )(?<!\bshould )(?<!\bwould )(?<!\bwill )(?<!\bmust )
      \b(?:has|have) ${NOW}(?:deleted|removed|erased) (?:all (?:of )?)?(?:this|that|these|those|the|your|such)(?: personal)? (?:data|information|records?|details)\b`,
  ),
  rule(
    "form-link",
    "use_form",
    rx`\bto submit (?:a |your )?(?:data )?(?:deletion|privacy|removal) request,? (?:please )?click (?:on )?the following link\b`,
  ),
  rule(
    "confirm-link",
    "click_link",
    rx`
      \b(?:click|follow|open|use) (?:on )?(?:the|this) (?:following )?(?:link|button)\b
      |\bverification (?:link|code)\b
      |\b(?:verify|confirm) your e-?mail\b
      |\b(?:verify|confirm)\b[^.!?]{0,60}\b(?:link|button)\b`,
  ),
  rule(
    "id-document",
    "wants_id",
    rx`\b(?:government[- ]issued|photo id|driver'?s licen[cs]e|passport|identity document|proof of identity|copy of (?:your )?id|notari[sz]ed|power of attorney)\b`,
  ),
  rule("postal-detail", "wants_details", POSTAL_DETAIL),
  rule("more-details", "wants_details", NEEDS_MORE),
  rule("named-detail", "wants_details", NAMED_DETAIL),
  // A deadline followed by the address to confirm at, even without the word "link".
  rule(
    "confirm-by",
    "click_link",
    rx`\bplease (?:confirm|verify)(?: your request)? within (?:the next )?\d{1,3} (?:minutes?|hours?|days?) *: *<?https?://`,
  ),
  rule("holds-nothing", "no_record", HOLDS_NOTHING),
  rule("nothing-located", "no_record", NOTHING_LOCATED),
  rule(
    "actioned",
    "done",
    rx`\b(?:this|your request) (?:was|has been) actioned(?: on \d[\d/.-]{0,20})?${SENTENCE_END}`,
  ),
  rule("search-empty", "no_record", SEARCH_EMPTY),
  rule("no-data-named", "no_record", NO_DATA_NAMED),
  rule("no-record-kept", "no_record", NO_RECORD_KEPT),
  // Only where the sentence ends: "honored in part" and "honored to the extent we hold data" say less.
  weakRule(
    "honored",
    "done",
    rx`
      \b(?:(?:this|your|the) (?:(?:privacy|deletion|removal|erasure|data) )?request (?:was|has (?:now )?been) (?:fully |successfully )?honou?red
      |we(?: have|'ve) (?:now )?(?:fully |successfully )?honou?red (?:this|your|the) (?:(?:privacy|deletion|removal|erasure|data) )?request)${SENTENCE_END}`,
  ),
  // It names no deletion, so it's read after every demand and after "nothing held".
  weakRule(
    "processed",
    "done",
    rx`
      \b(?:has|have) ${NOW}been (?:processed|completed)\b
      |\b(?:we have|we've) ${NOW}(?:completed|processed)\b
      |\bsuccessfully processed\b
      |\brequest (?:is|has been) complete`,
  ),
  weakRule(
    "marked-complete",
    "done",
    rx`
      \b(?:(?:we have|we've) ${NOW}(?:marked ${A_REQUEST} (?:as )?(?:complete|completed|processed)
      |taken (?:the |appropriate |necessary |required |requested )?action (?:as )?per ${A_REQUEST})
      |(?:this|your|the) (?:(?:privacy|deletion|removal|erasure|data) )?request (?:has been|was) ${NOW}marked (?:as )?(?:complete|completed|processed)
      |we have searched our records and resolved ${A_REQUEST})${SENTENCE_END}`,
  ),
  // Only requests "should be sent to" it: "questions should be directed to support@" closes many receipts and moves nothing.
  rule(
    "write-elsewhere",
    "moved",
    rx`
      \b(?:instead|no longer (?:monitored|used|in use|active)|not monitored|new (?:e-?mail )?address
      |(?:send|direct|forward|submit|resubmit) (?:your|this|the|all|any|such)\b[^.!?]{0,60}\bto
      |(?:reached|contacted|written to|emailed|sent (?:this|your request) to) (?:an? |the )?(?:incorrect|wrong) (?:e-?mail )?(?:address|inbox|mailbox)
      |requests?\b[^.!?]{0,40}?\b(?:should|must) be (?:directed|sent|forwarded|submitted|addressed|emailed) to)\b[^!?]{0,260}?[\w.+-]{1,64}@[\w-]{1,63}\.\w
      |\brequests(?: for [^.!?]{1,60}?)? are not (?:processed|handled|accepted|actioned) (?:through|via|at|in|from) (?:this|the|our) (?:e-?mail )?(?:inbox|mailbox|address|account)\b
      [^!?]{0,260}?(?<![\w.+-])${PRIVACY_INBOX}[\w-]{1,63}\.\w`,
  ),
  rule("gave-up-data", "no_record", GAVE_UP_DATA),
  // "Complete the ... form" counts only where it opens a sentence: "we will complete the removal from our portal" is a receipt.
  rule(
    "form-or-portal",
    "use_form",
    rx`
      \b(?:web ?form|online form|our form|privacy (?:portal|center|request page)|opt[- ]?out (?:form|page|portal)
      |submit (?:your|the|a) request (?:through|via|using|at|on)|complete (?:the|our) (?:form|portal)
      |(?:^|(?<=[.!?:;)] ))complete (?:the|our) (?:[\w-]+ ){1,5}?(?:form|portal)
      |(?:do|does) not (?:accept|process)[^.!?]{0,60}(?:by|via|through|over) e-?mail
      |(?:sent|submitted|received) (?:by|via|through) e-?mail (?:are|is) not (?:processed|accepted)
      |not intended for privacy[- ]related requests
      |not an? (?:approved|accepted|valid|designated) (?:method|channel|way|address) (?:for|of|to) submit(?:ting)?
      |not monitored)\b
      |\b(?:this|the|our) (?:e-?mail address|address|inbox|mailbox)\b[^.!?]{0,40}\b(?:does not|cannot|will not) (?:accept|process|take)\b
      |\b(?:please|you (?:must|need to|will need to|have to))\b[^.!?]{0,80}\b(?:use|complete|submit|fill (?:in|out))\b[^.!?]{0,60}\b(?<!contact )(?:form|portal|privacy (?:choices|cent(?:er|re)))\b
      |\b(?:to|can|may) (?:opt[- ]?out|submit (?:a|your) request|exercise your (?:privacy )?rights)\b[^.!?]{0,80}\b(?:visit|go to|use|using)\b
      |\bplease visit\b[^.!?]{0,80}\b(?:opt[- ]?out|privacy|request)`,
  ),
  // A receipt can say how to file the request elsewhere. A status page or an optional portal leaves it a receipt.
  rule(
    "form-only",
    "use_form",
    rx`
      \b(?<!not )only accepts? (?:privacy )?requests? submitted (?:via|through|using) (?:our|the|its) privacy (?:request )?form\b
      |\b(?:this|the) (?:e-?mail address|mailbox|inbox) is not one of (?:our|the) (?:approved|designated) (?:methods|channels) for (?:submitting )?(?:privacy|deletion|removal) requests\b
      |\b(?:your (?:privacy )?request|(?:privacy|deletion|removal) requests?|requests? for (?:deletion|erasure|removal)) (?:must|can only) (?:be (?:submitted|filed)|originate) (?:separately )?(?:through|via|using) (?:our|the)\x20
      (?:(?:self[- ]service |privacy )?(?:portal|request form)|self[- ]service options? on (?:our|the) website)\b
      |\b(?:fastest|quickest|easiest) way to have your (?:privacy )?request processed is (?:through|via) (?:our|the) (?:self[- ]service |privacy )?portal\b
      |(?:^|(?<=[.!?] ))to be removed from our commercial dataset,? please visit\b
      |(?:^|(?<=[.!?] ))(?:please )?visit our privacy choices portal[.!]?$`,
  ),
  rule(
    "resubmit-by-form",
    "use_form",
    rx`
      \bplease (?:re-?)?submit your (?:privacy |deletion )?request\b[^.!?;]{0,80}?\b(?:via|through|using|on) (?:the|our) (?:privacy |online |web ?)?(?:request )?form\b
      |\bplease click here\b[^!?]{0,400}?\bto (?:fill (?:out|in)|complete|submit) (?:a|the|our) (?:[\w-]+ ){0,3}?(?:request|privacy|deletion|removal|erasure|opt[- ]?out) form\b
      |\brequests? (?:cannot|can not|can't) be (?:made|submitted) (?:through|via|by|at) (?:e-?mail\b|this (?:e-?mail|address|mailbox|inbox)\b|[\w.+-]{1,64}@)`,
  ),
  // Only the company refusing the request: "we have not declined" and "our refusal to sell" refuse nothing.
  rule(
    "refusal",
    "refused",
    rx`
      \b(?:unable to (?:process|verify|honou?r|complete|fulfil)|cannot (?:process|verify|honou?r|complete|fulfil)|can'?t (?:process|verify)
      |(?:is|has been|are) (?:denied|declined|rejected)|we (?:deny|decline)|we (?:reject|refuse) ${ANY_REQUEST}\b
      |we(?: are|'re) (?:denying|declining|rejecting|refusing)(?: (?:your|the|this|that|such|any|all))?(?: [\w'-]+){0,3}? ${REQUESTS}\b
      |not (?:subject to|covered by|applicable)|does not apply|exempt|(?:only|solely) (?:to|for) residents|will not be (?:taking action|acting) on
      |(?:have|has|had|was|were) (?:now )?(?:been )?(?:closed|cancell?ed)\b[^.!?;]{0,40}?\bwithout (?:taking|having taken) (?:any )?action)\b
      |\b(?:have|has) not (?:been )?(?:deleted|removed|erased|processed)\b
      |\bcannot be (?:deleted|removed|erased|processed|completed|honou?red)\b
      |\b(?:requests?|submissions?|applications?)\b[^.!?;]{0,40}?\b(?:is|are|was|were|has been|have been|had been) (?:hereby )?(?:refused|denied|declined|rejected)\b
      |\bwe(?: (?:have|had|must|hereby|therefore|respectfully|regretfully|unfortunately)){1,4} (?:refused?|declined?|rejected|denied) ${ANY_REQUEST}\b
      |\b(?!(?:you|reply|response|answer|letter|e-?mail|message)\b)[a-z][\w&.-]{0,60} declines (?:to (?:process|act on|honou?r|comply with|fulfil+|action|delete|remove|erase)\b|${ANY_REQUEST}\b)
      |\bonly (?:process|accept|honou?r|respond to|fulfil+) (?:[\w-]+ ){0,3}requests? (?:from|of|by|for) [^.!?;]{0,40}?\bresidents\b
      |\bour (?:formal |final )?refusal\b(?! to (?:sell|share|rent|trade|disclose))
      |\brefusal of (?:your|the|this) (?:[\w-]+ ){0,2}?(?:requests?|submissions?|applications?)\b`,
  ),
  rule("opted-out", "suppressed", SUPPRESSION),
  // The person has a step left, unlike "we will verify your identity using the form you sent".
  rule(
    "identity-form",
    "use_form",
    rx`\b(?:please|you (?:can|must|need to|have to)) (?:verify|confirm) your identity (?:by (?:filling (?:out|in)|completing|submitting)|at|through|via|using) (?:a |the |our |this )?(?:privacy |verification )?(?:form|portal)\b`,
  ),
  rule(
    "receipt",
    "received",
    rx`
      (?:^|(?<=[.!?] ))(?:just )?confirming that we got your (?:privacy |deletion )?request\b
      |\byour (?:privacy |deletion )?requests? will be reviewed and processed separately\b
      |\b(?:received|receipt of|acknowledge|thank you for (?:contacting|your)|ticket|case (?:number|id)
      |(?:will|'ll) (?:respond|review|process|get back|delete|remove|erase)|will be (?:deleted|removed|erased|suppressed|processed|completed)
      |(?:aim|try|strive) to (?:respond|reply|get back)|request has been (?:successfully )?(?:submitted|logged|created))\b
      |\b(?:not (?:been )?(?:completed|processed|finished) yet|(?:stays?|remains?) open|on file|in progress|pending|under review|being (?:processed|reviewed)
      |will (?:email|contact|notify|update|reach out to) you|will be in touch)\b`,
  ),
  // "We will begin the process once you verify your identity" waits for the person, so it's no receipt.
  rule(
    "will-begin",
    "received",
    rx`
      (?:^|[.!?;])(?![^.!?;]{0,600}\b(?:once|after|when|until|unless|if|upon|as soon as) (?:you|your|we (?:have )?(?:receive|hear|get|verif|confirm)))
      [^.!?;]{0,600}\bwe (?:will|'ll) (?:begin|start) (?:this|the|your) (?:\w+ )?(?:process|request)\b`,
  ),
  // Checked last, so these read only a reply nothing above could.
  rule(
    "types-processed",
    "done",
    rx`\brequest types? (?:that )?(?:we|you) (?:have )?(?:processed|completed|fulfilled)\b[^!?;]{0,200}?\b(?:delete|deletion|erase|erasure)\b`,
  ),
  rule(
    "have-not-found",
    "no_record",
    rx`
      \b(?:(?:have|has) not (?:found|located|identified|been able to (?:find|locate|identify))|(?:were|was|are|is) not able to (?:find|locate|identify)|(?:did|could) not identify)
      \x20(?:any |a |your )?(?:personal |matching )?(?:records?|information|data|details|match(?:es)?|profiles?|listings?|entries)\b
      (?![^.!?;]{0,200}\b(?:yet|so far|still|continu\w*|ongoing|further|more time|remain\w*|at this (?:stage|time|point))\b)`,
  ),
];

/* Words that mention something without saying it ------------------------------------ */

/**
 * Taken out of the reply before any rule reads it. "You do not need to fill in
 * the form" is no demand to use it, and "we do not require government ID"
 * denies one. A comma, a dash or "but" ends the denial, so "we do not require
 * ID, but please send your date of birth" still asks.
 */
export const NOT_ASKED = rx`
  \b(?:(?:do|does|did) not|don'?t|doesn'?t|no) need to\b[^.!?;]*
  |\b(?:(?:do|does|did|have|has|had) not|don'?t|doesn'?t|didn'?t|haven'?t|hasn'?t|never) (?:ask(?:ed)?|request(?:ed)?|require[ds]?|need(?:ed)?|demand(?:ed)?)\b(?:(?!\bbut\b| - |[–—])[^.!?;,:])*
  |\b(?:states?|claims?|says|said|suggests?) that (?:we|[\w.' -]{1,40}) (?:required|asked|demanded|requested)\b(?:(?! - |[–—])[^.!?;,:])*
  |\b(?:(?:is|are|am) not (?:asking (?:you )?(?:for|to)|(?:requesting|requiring|seeking) (?:any |from you )?)|you are not (?:required|obliged|obligated) to (?:provide|send|submit|give|supply)
  |(?:(?:need|require) )?no (?:additional|further|more|other) (?:information|details|identification|verification|documents?)(?: (?:or|and) [\w-]+)? (?:(?:is|are) (?:required|needed|necessary|requested)|from you)
  |providing (?:additional|further|more) (?:information|details) is not (?:required|needed|necessary))\b
  (?:(?!\b(?:but|other than|except|apart from|besides|beyond|unless|until)\b| - |[–—])[^.!?;,:])*`;

/** A new clause may ask on its own: "..., and we need your phone number". */
const NEW_CLAUSE = piece`,? (?:and|but|however) (?:we|you|please|our|kindly)\b`;
const TO_THE_END = piece`(?:(?!${NEW_CLAUSE})[^.!?;])*`;

/** "We will write once all actions have been completed" is not done; "after review, it has been deleted" is. */
const NOT_YET = piece`\b(?:once|when|after|until|as soon as|if)\b[^,.!?;]*`;
const HOLD_WORDS = piece`(?:holds?|held|have|has|had|maintain\w*|stores?|stored|possess\w*|keeps?|kept|retain\w*)`;
const CANNOT = piece`\b(?:cannot|can not|can'?t|could ?n[o']?t|unable to|not able to)\b`;

/**
 * Something else is gone or finished: the request itself, an attachment, a
 * check of who you are, a copy of the data you didn't ask for. Not in the
 * script this comes from, where a person read each answer.
 */
const NOT_YOUR_DATA = piece`
  \b(?:deleted|removed|erased) (?:your|this|the|an?|any) (?:[\w-]+ ){0,2}?(?:requests?|tickets?|cases?|messages?|attachments?|holds?|requirements?|restrictions?|duplicates?)\b
  |${STARTS_SENTENCE}(?:your|the|this) (?:[\w-]+ ){0,2}?(?:request|ticket|case|message|attachment|hold|requirement|restriction)s? (?:has been|have been|was|were) (?:deleted|removed|erased)\b
  |\b(?:data|information|records?|listings?|accounts?|requests?) (?:that|which) (?:has|have|was|were) (?:already )?(?:been )?(?:deleted|removed|erased)\b
  |\b(?:verification|identity check|validation|authentication|payment|order|refund|subscription|registration|(?:access|disclosure|correction) request|request (?:to (?:know|access|correct)|for (?:access|disclosure|correction|a copy))|review|search|investigation|(?:first|next|second|initial) (?:step|stage|phase)|step \d)\b[^.!?;]{0,40}?\b(?:processed|completed?)\b
  |\b(?:processed|completed)(?: processing| handling)? (?:our|the|your|this|an?) (?:[\w-]+ ){0,2}?(?:verification|identity check|validation|authentication|payment|order|refund|subscription|registration|review|search|investigation|step|stage|phase|e-?mail|message|(?:access|disclosure|correction) request|request (?:to (?:know|access|correct)|for (?:access|disclosure|correction|a copy)))\b`;

/** Taken out before "done" is read. */
const NOT_DONE = rx`
  ${CANNOT} (?:confirm|verify|guarantee|say|tell|state|determine)\b[^.!?;]*
  |\b(?:may|might|could|should) (?:already |now )?have been\b[^.!?;]*
  |\bif (?:any|there (?:is|are|was|were)|you (?:were|are|appear\w*) (?:in|on|listed)|(?:we|they|it|our (?:company|systems?|records|databases?)) (?:${HOLD_WORDS}|finds?|found|locate[sd]?))\b[^.!?;]*
  |\b(?:does|do|did|is|are) not (?:constitute|represent|amount to|serve as|mean|indicate|imply|confirm)\b[^.!?;]*
  |\b(?:is|are) not (?:a|an|your) (?:confirmation|notice|notification)\b[^.!?;]*
  |${NOT_YET}
  |\b(?:processed|completed?)\b(?:(?!delet|remov|eras|suppress)[^!?]){0,80}?\b(?:(?:unable to|did not|could not|cannot) (?:find|locate)|found no)\b
  |\b(?:processed|completed?|actioned)\b(?:(?!delet|remov|eras|suppress)[^!?]){0,120}?\b(?:if (?:present|found|it exists)|will be (?:deleted|removed|erased|suppressed)|(?:will|'ll|shall) (?:delete|remove|erase|suppress)|within \d{1,4} (?:business |calendar |working )?days)\b
  |\b(?:processed|completed?)\b[^.!?;]{0,80}?\b(?:if|to the extent(?: that)?) (?:any|there (?:is|are|was|were)|(?:we|they|it|our [\w-]+) ${HOLD_WORDS})\b
  |\b(?:will|'ll|shall) (?:send|e-?mail|notify|write|confirm|let you know|receive)\b[^.!?;]*
  |\byou (?:can|may|will be able to) (?:confirm|verify|check|see) (?:that|whether|if) [^.!?;]{0,120}?\b(?:has|have) been (?:deleted|removed|erased) (?:after|in|within) \d{1,4} (?:business |calendar |working )?(?:hours|days|weeks)\b
  |${NOT_YOUR_DATA}`;

/** Only where the word that asks isn't just before it: "for more information" points somewhere, "ask you for more information" asks. */
const NOT_AFTER_ASKING = [
  "ask",
  "asks",
  "asked",
  "asking",
  "ask you",
  "asks you",
  "asked you",
  "asking you",
  "request",
  "requests",
  "requested",
  "requesting",
  "wait",
  "waiting",
  "need",
]
  .map((word) => String.raw`(?<!\b${word} )`)
  .join("");
const TO_GIVE = piece`(?:(?!${NEW_CLAUSE}|\b${GIVE}\b)[^.!?;]){0,300}\b${GIVE}\b`;

/** Taken out before a demand for details is read: offers of information, pointers to a policy, and "if we need more". */
const NO_DEMAND = rx`
  \bif (?:[^,.!?;]{0,60}?\bor )?(?:we|they|our team) (?:reasonably )?(?:need|require)s?\b[^,.!?;]*
  |\bif (?:any )?(?:additional|more|further|other) (?:information|details|identifiers) (?:is|are) (?:needed|required|necessary)\b[^,.!?;]*
  |\bif you have (?:any )?(?:additional|more|further|other) (?:information|details|context)\b[^.!?;]{0,300}?\b(?:feel free|you (?:may|can)|(?:are|be) welcome)\b[^.!?;]*
  |\b(?:if you (?:need|require|want|would like|wish to (?:have|receive|obtain|know))|for) (?:any )?(?:additional|more|further) (?:information|details)\b(?=[^.!?;]{0,500}?\b(?:see|visit|refer|consult|click|go to|please (?:review|view|read))\b)
  |\b(?:see|visit|refer to|consult|review|view|read) (?:our|the)\b[^.!?;]{0,80}?\bfor (?:any )?(?:additional|more|further) (?:information|details)\b(?: (?:about|on|regarding|concerning)\b[^,.!?;:]*)?${SENTENCE_END}
  |\bthank(?:s| you) for (?:[\w-]+ ){0,4}?(?:additional|more|further) (?:information|details)\b
  |\bif you (?:would like us to investigate (?:this matter )?further|believe (?:that )?we hold other information),? please (?:could|can) you provide (?:some )?(?:additional|further) information\b
  |\bif you have not already done so, please provide [^.!?;]{1,90} as this may help us\b
  |${STARTS_SENTENCE}(?:additional|more|further) (?:information|details) (?:on|about|regarding|concerning)\b[^.!?;]{0,200}?\b(?:(?:is|are) available|(?:can|may) be (?:found|obtained))\b
  |\bif you (?:want|wish|like|prefer|would like)(?: to)?, [^.!?;]*
  |\bif (?:you (?:still )?(?:find|see|notice|spot|discover|come across)|(?:it|your (?:information|data|listing|record|profile)) (?:has |have |ever |should )?(?:re-?)?appears?(?:ed)?)\b[^.!?;]*
  |\bour (?:previous|earlier|prior|initial) request for (?:additional|more|further) (?:information|details) was (?:only )?(?:intended|meant)\b
  |${STARTS_SENTENCE}for (?:any |some )?${MORE}\b
  |\b(?=for )${NOT_AFTER_ASKING}for (?:any |some )?${MORE}\b(?:(?= *(?:[.!?;,]|$))| (?:about|on|regarding|concerning|as to)\b[^,.!?;:]*)
  |\b(?:if|should) you (?:have (?:any )?(?:further |additional |other |more )?(?:questions|concerns|queries|comments),? (?:or|and) )?(?:need|require|want|would like|wish(?: to (?:have|receive|obtain|know))?) (?:any |some )?${MORE}\b
  |\b(?:if|should) you (?:nevertheless |still |do )?(?:have (?:any |good )?reason to (?:believe|think|suspect)|believe|think|suspect|feel)\b
  (?=${TO_GIVE}(?:(?!${NEW_CLAUSE})[^.!?;]){0,300}?\b(?:further|additional|more|other|detailed|supporting) (?:details|information|evidence)\b)${TO_THE_END}
  |\bif you (?:have |had )?(?:made|submitted|sent|are making) (?:a |an )?requests? (?:to (?:disclose|know|access|receive|obtain)|for (?:access|disclosure|a copy))\b${TO_THE_END}
  |\b(?:in (?:some|certain|rare|limited) (?:cases|circumstances|instances)|where (?:necessary|needed|appropriate|required)|if (?:necessary|needed)|when (?:necessary|needed)|occasionally|sometimes),?\x20
  (?:[\w-]+ ){0,2}?(?:may|might|could) (?:also )?(?:need|require|request|ask(?: you)? for)\b${TO_THE_END}`;

const LOOKED_FOR = piece`found no|(?:did not|could not|cannot|can't|couldn't|didn't|unable to) (?:find|locate)`;
const OUR_LETTER = piece`(?:request|e-?mail|letter|message|correspondence|ticket|submission)`;
/** Taken out before "nothing held" is read: words about the letter, about other people, or about what might be found. */
const NOT_ABOUT_YOU = rx`
  \bno (?:records?|trace) of (?:(?:your|the|a|an|any|this|our) )?(?:receiv|request|e-?mail|letter|message|correspondence|previous|prior|earlier)\w*\b[^.!?;]*
  |\bif\b[^,.!?;]*
  |\b(?:did|do|have|has|could) not (?:find|found|locate|located) (?:your|the|this|that|our|a|an|any) (?:request|e-?mail(?=s? (?:in|to|into) (?:our|the|this|that) (?:inbox|mailbox))|letter|message|correspondence|ticket|submission)\w*\b[^.!?;,]*
  |\bunable to (?:find|locate) (?:your|the|this|that|our|a|an|any) (?!e-?mail address)${OUR_LETTER}\b[^.!?;,]*
  |\b(?:cannot|can not|can'?t|could ?n[o']?t|unable to|not able to|so (?:that )?we can|before we can|in order to)\b (?:[\w-]+ ){0,2}?(?:confirm|verify|guarantee|say|state|determine|establish|ensure) that no (?:personal )?(?:data|information|records?)\b[^.!?;]*
  |\b(?:do|does) not (?:have|hold|maintain|store|possess|process)\b(?:(?!\b(?:you|your)\b)[^.!?;,]){0,80}?
  \b(?:individuals?|people|persons?|residents?|consumers?|citizens?|anyone|anybody|those|customers?|data subjects?)(?: (?:who|that|are|is|live|living|reside|residing|located|based)){0,3}
  \x20outside(?: of)? (?:the )?(?:u\.?s\.?|united states|eu|eea|uk|united kingdom|canada|california|australia)\b[^.!?;]*
  |\b(?:${LOOKED_FOR}) (?:any |an? |the |your )?(?:[\w-]+ ){0,2}?(?:issues?|problems?|errors?|reasons?|basis|attachments?|forms?|signatures?|proof|documents?|violations?|authori[sz]ation|evidence of (?:your |an? )?(?:identity|authori[sz]ation|verification))\b[^.!?;]*
  |\b(?:${LOOKED_FOR})\b[^.!?;]{0,160}?\b(?:without|unless|until|(?:because|since|as) (?:you|your|the (?:request|letter|e-?mail|message)))\b[^.!?;]*
  |\b(?:have|has|hold|holds) no (?:personal )?(?:records?|data|information) (?:on file )?(?:(?:about|on|regarding|for) (?:your|the|this|that|an?|any) (?:[\w-]+ )?(?:request|enquiry|inquiry|ticket|case|status)|(?:about |on |regarding )?(?:when|whether|how|why|where|what)|retention|sharing|protection|brokers?)\b[^.!?;]*`;

const STILL_TO_DO = piece`(?:verif(?:y|ied|ication)|confirm(?:ed|ation)?|validat(?:e|ion)|authenticat(?:e|ion)|complet(?:e|ed|ion)|continue|proceed|finish|finali[sz]e|process)`;
const ABOUT_REQUESTS = piece`(?:submit\w*|opt(?:ing)?[- ]?out|exercis\w*|requests?|requesting|delet\w*|eras\w*|remov\w*|choices)`;
const ABOUT_FORMS = piece`(?:${ABOUT_REQUESTS}|complet\w*|form|fill)`;
/** Taken out before "use our form" is read: how to ask next time, and pages to read rather than to ask on. */
const NO_REDIRECT = rx`
  \b(?:for|in|with) (?:any |all )?(?:future|further|other|new|subsequent|additional) (?:requests?|enquir\w*|inquir\w*|questions?|privacy matters)\b[^.!?;]*
  |\bif you have (?:more than one|another|additional) e-?mail address\b[^.!?;]{0,200}?\b(?:web ?form|online form)\b
  |\bfor (?:any )?(?:additional|more|further) (?:information|details)(?: (?:about|on|regarding|concerning)\b(?:(?!\b${ABOUT_REQUESTS}\b)[^.!?;:]){0,200}?)?,?\x20
  please (?:visit|see|review|read|refer to|consult) our privacy (?:notice|policy|statement)\b(?!(?: ?[:(<]{0,3} ?https?://\S+)?,? (?:to|and|or|where|which|for)\b)
  |\b(?:if|for|should) (?:you have |there are |you (?:still )?have )?(?:any )?(?:additional |further |more )?(?:questions|queries|concerns)\b(?:(?!\b${ABOUT_FORMS}\b)[^.!?;:]){0,120}?
  ,? (?:please |kindly )?(?:visit|see|review|read|refer to|consult) (?:our|the) privacy (?:cent(?:er|re)|policy|notice|statement|choices|portal)\b(?![^.!?;]{0,120}?\b${ABOUT_FORMS}\b)
  |\bif you (?:wish|want|would like|prefer) to (?:provide|give|send|submit|share|add)(?: us)?(?: with)? (?:additional|more|further|other) (?:contact |personal )?(?:information|details|addresses)(?: for (?:removal|deletion|suppression))?,?\x20
  please (?:submit|use|send|do so)\b[^.!?;]{0,60}?\bform\b(?![^.!?;]{0,200}\b${STILL_TO_DO}\b)`;

/** Taken out before "click the link" is read: optional links, and one that only comes after filling in a form. */
const NO_CLICK = rx`
  \bif you (?:only )?(?:wish|want) to unsubscribe from (?:our )?marketing e-?mails?,? you (?:may|can) (?:also )?use (?:this|the) (?:following )?link\b
  |\bif you (?:wish|want|would like|prefer) to (?:provide|give|send|submit|share|add)(?: us)?(?: with)? (?:a|an|another|any other|other|additional|alternat(?:e|ive)) (?:[\w-]+ ){0,2}?e-?mail(?: address(?:es)?)?\b
  (?:(?!\b${STILL_TO_DO}\b)[^.!?;]){0,100}?\b(?:click|follow|open|use) (?:on )?(?:the|this) (?:following )?(?:link|button)\b(?![^.!?;]{0,200}\b${STILL_TO_DO}\b)
  |\b1[.)] *(?:navigate|go) to <?(?:https?://|www\.)\S{1,200}[^!?]{0,200}?\b[2-9][.)] *(?:click|follow|open|use) (?:on )?(?:the|this) (?:verification |confirmation )?link(?: that (?:was|is|will be))? sent to your e-?mail\b`;

const FOR_ANOTHER = piece`\b(?:on behalf of|for (?:someone|somebody|anyone) else|for another (?:person|individual)|(?:as )?an? authori[sz]ed agent)\b`;
const NOT_FOR_YOU_TOO = piece`(?![^.!?;]{0,300}\b(?:yourself|your own|or (?:as|on|for|an?)\b))`;
/** Taken out before a demand for ID is read: papers asked only of someone writing for another person, and what they may ask later. */
const NO_ID_DEMAND = rx`
  \b(?:we|our team) (?:may|might|could) (?:also |then |still )?(?:need|require|request|ask(?: you)?(?: for| to)?)\b${TO_THE_END}
  |\b(?:if|when|where) (?:you|the request|this request|a request|submitting|acting)\b${NOT_FOR_YOU_TOO}[^.!?;]{0,80}?${FOR_ANOTHER}${TO_THE_END}
  |\b(?:letter of authori[sz]ation|power of attorney)\b[^.!?;,]{0,80}?\b(?:if|when) (?:you|the request|this request|submitting|acting)\b${NOT_FOR_YOU_TOO}[^.!?;]{0,80}?${FOR_ANOTHER}`;

/** What is taken out of the reply before each meaning's rules read it. "Refused" has steps of its own, below. */
export const SET_ASIDE: Partial<Record<RuleMeaning, RegExp>> = {
  done: NOT_DONE,
  suppressed: rx`${NOT_DONE}|\bwhether\b[^.!?;]*`,
  no_record: NOT_ABOUT_YOU,
  wants_details: NO_DEMAND,
  wants_id: NO_ID_DEMAND,
  use_form: NO_REDIRECT,
  click_link: NO_CLICK,
};

/* "Done", more closely ------------------------------------------------------------------ */

export const SUPPRESSED = SUPPRESSION;
/** A list numbered "1." is one sentence. */
export const LIST_SENTENCE = /((?<!\d)[.!?;])/;
export const SALE_OPT_OUT = /\b(?:do[- ]not[- ](?:sell|share)|opt(?:ed)?[- ]?out of (?:the )?(?:sale|sharing))\b/;
export const DELETION_WORD = /\b(?:delet|eras|remov)/;
export const DELETED_WORD = /\b(?:deleted|removed|erased)\b/;
/** Off a mailing list, which says nothing of the data they hold and sell. "From our databases and mailing lists" goes past the list. */
export const OFF_A_LIST = rx`
  \b(?:deleted|removed|erased)\b(?:(?!\b(?:from|deleted|removed|erased)\b)[^.!?;,]){0,80}? from\x20
  (?:(?:our|the|its|their|this|that|any|all|of|company|internal|e-?mail|sms|text|phone|postal|direct|weekly|monthly) ){0,5}?
  (?:(?:mail(?:ing)?|marketing|e-?mail|contact|distribution|subscri(?:ber|ption)|newsletter|call(?:ing)?|phone|sms|text)(?: e-?mail| mailing)? lists?
  |newsletters?|marketing (?:e-?mails?|communications?|messages?|materials?|mailings?))\b
  (?!(?:,| and| or| as well as)[^.!?;]{0,60}?\b(?:systems?|data ?bases?|records|files|servers|crm)\b)`;
const YOUR_DATA = piece`your (?:personal )?(?:data|information|details|records?|account|profile)`;
/** "Removed you from our mailing list and deleted your data" says both, whichever comes first. */
export const DELETED_TOO = rx`
  \b(?:and|then|also) (?:we )?(?:have )?(?:also |then |permanently ){0,2}(?:deleted|erased) (?:all )?(?:of )?${YOUR_DATA}\b
  |\b${YOUR_DATA} (?:(?:has|have) (?:also |now )?been|was|were) (?:also |permanently ){0,2}(?:deleted|erased)\b
  |\band ${YOUR_DATA} (?:permanently )?(?:deleted|erased)\b`;

/* What rules a meaning out, wherever the reply says it -------------------------------------- */

const DENIED = piece`
  \b(?:have|has|had|was|were|is|are) not (?:yet )?(?:been )?(?:deleted|removed|erased|suppressed)\b
  |\b(?:no|none of (?:your|the|our)) (?:personal )?(?:data|information|records?|details)\b[^.!?;]{0,30}?\b(?:was|were|has been|have been|is being|will be) (?:deleted|removed|erased|suppressed)\b
  |\bnothing (?:was|has been|will be) (?:deleted|removed|erased|suppressed)\b`;
/** Part of it is gone, so part of it isn't. */
const ONLY_SOME = piece`
  \b(?:deleted|removed|erased|completed|processed|honou?red) (?:only )?(?:some|part|a (?:part|portion)|most|certain|in part)\b
  |\b(?:some|part|a portion|most) of (?:your|the|this)\b[^.!?;,]{0,60}?\b(?:has|have|was|were) (?:now )?(?:been )?(?:deleted|removed|erased)\b
  |\b(?:deleted|removed|erased)\b[^.!?;]{0,60}? from (?:only )?(?:one|some|part|most|certain|several) (?:of|sites?|databases?|lists?)\b
  |\bpartial(?:ly)? (?:deleted|removed|erased|completed?|processed|honou?red|deletion|removal|erasure)\b`;
/** "We cannot confirm whether we hold information under another email": a search that may have missed you. */
const HEDGED = piece`${CANNOT} (?:confirm|say|tell|determine|rule out|guarantee)\b (?:whether|if)\b`;
/**
 * They hold something after all: "but your record is on our site", "other than
 * your purchase history". What the letter itself told them doesn't count.
 */
const STILL_HELD = piece`
  \b(?:however|but|although|though),? (?:we|our|your|some|another|other|an?)\b[^.!?;]{0,80}?(?<!\bnot )(?<!n't )\b(?:do (?:have|hold)|still (?:have|holds?|appears?|exists?)|(?:may|might) (?:still )?(?:have|hold|be|exist|appear)|(?:is|are) (?:still |also )?(?:on|in|listed|held|public|available)|holds?|remains?)\b
  |\b(?:other than|except(?: for)?|apart from|aside from|besides|beyond) (?:your|a|an|some|public|publicly|certain|the) (?!(?:[\w-]+ )?(?:e-?mails?|message|request|letter|correspondence|details|information|data)\b)`;
/** An empty result from one system is provisional while a search goes on. Hearing an appeal is not a search. */
const SEARCH_CONTINUES = piece`
  \b(?:we(?: are|'re)|our team is) (?:still )?(?:checking|searching|investigating|reviewing)\b
  |(?:^|(?<=[.!?;] ))we(?: will|'ll| continue to) (?:also |then |continue to )?(?:check|search|investigate|review)\b(?! (?:your|the|any|this|that) (?:concerns?|appeals?|objections?|complaints?|disputes?)\b)
  |\b(?:search|investigation|review) (?:continues|is (?:still )?(?:ongoing|in progress|underway))\b
  |\b(?:request|case) (?:remains|is still) open\b`;
/** A "yet" about a law ("the state does not, yet, have privacy regulations") isn't about the request. */
export const STILL_OPEN = rx`
  \b(?:yet(?![^.!?;]{0,40}\b(?:laws?|regulations?|legislation|statutes?)\b)|pending|in progress|under review|being (?:processed|reviewed)|additional (?:time|\d{1,4} (?:calendar |business )?days))\b`;

export const RULED_OUT: Partial<Record<RuleMeaning, RegExp>> = {
  done: rx`${DENIED}|${HEDGED}|${ONLY_SOME}|\bthere is no (?:personal )?(?:data|information) available (?:for deletion|to delete)\b`,
  no_record: rx`${HEDGED}|${STILL_HELD}|${SEARCH_CONTINUES}`,
  suppressed: rx`
    ${DENIED}|${HEDGED}|${STILL_OPEN}
    |\b(?:unsuccessful|failed|not (?:yet )?(?:been )?(?:blocked|opted out|successful))\b
    |(?:${SUPPRESSION})(?: of [^.!?;]{0,120}?)? *(?:\?|(?:only )?(?:if|once|when|after|unless)\b)`,
};

/**
 * "Reply with that number. We will check it": a check that waits for something
 * the person may send is an offer, not a search going on. Only where the
 * sentence just before asks for something to check. The first group is kept:
 * it can say the case is still open.
 */
export const OFFER_TO_CHECK = rx`
  ((?:^|(?<=[.!?;] ))if you\b[^.!?;]{0,200}?\b(?:send|reply|respond|share|provide|forward|give)(?: (?:us|it|them|back)){0,2}(?: to (?:this|our|the) (?:e-?mail|address|message|team|mailbox))?(?: with)?\x20
  (?:your|the|that|this|those|these|its|their|any|a|an)(?: [\w'-]+){0,3}?\x20
  (?:(?:phone |mobile |telephone )?numbers?|identifiers?|ids?|handles?|details|information|screenshots?|urls?|links?|copy|(?:e-?mail|postal|street|home|mailing) address(?:es)?)\b[^.!?;]{0,200}[.!?;] *)
  we(?: will|'ll) (?:also |then )?(?:check|search|investigate|review)\x20
  (?:(?:it|this|that|them|these|those)(?= *[.!?;]|$)|which campaign it belongs to\b|our systems(?: and process your request for any matching records)?${STATEMENT_END})`;

/* "Refused", more closely ----------------------------------------------------------------- */

export const NOT_YET_CLAUSE = rx`${NOT_YET}`;
const REFUSED_WORD = piece`(?:is|are|was|were|has been|have been|had been|will be) (?:refused|denied|declined|rejected)\b`;
/**
 * Taken out before a refusal is read: a warning about not answering ("if you do
 * not, we will be unable to"), a refusal denied or asked about, and "your data
 * is not subject to processing", which says nothing is done with it.
 */
export const NO_REFUSAL: readonly RegExp[] = [
  rx`
    (?:\bif (?:you|we) (?:do not|don'?t|does not|doesn'?t|did not|didn'?t)(?:,| (?:reply|respond|verify|confirm|answer|complete|provide|hear|receive)\w*\b)
    |\bif we (?:receive|hear) no\b
    |(?:^|(?<=[.!?;:])) *without (?:a|your) (?:reply|response)\b)[^.!?;]{0,200}`,
  rx`
    (?:\b(?:no (?:part|portion|aspect|element)|nothing|none|not (?:one|any part))\b(?:(?!\b(?:and|but|however|so|because|although)\b)[^.!?;,]){0,80}?\b${REFUSED_WORD}
    |\b(?:state|explain|give|tell|provide|set out|specify|let (?:me|us) know)(?: (?:me|us))? (?:the |a |any )?(?:specific |exact )?reasons? (?:why |that )?
    (?:it|this|that|any part of [^.!?;,]{0,60}?|(?:the|your|this|my) (?:[\w-]+ ){0,2}?requests?) ${REFUSED_WORD})[^.!?;]{0,200}`,
  rx`
    \byour (?:personal )?(?:data|information|details) (?:is|are) (?:currently |therefore )?not subject to (?:(?:any|further|such|our|automated) ){0,3}
    (?:processing|direct marketing|marketing|disclosure|sale|sharing|profiling|transfers?)\b
    (?![^.!?;]{0,120}\b(?:requests?|requirements?|obligations?|restrictions?|laws?|acts?|statutes?|regulations?|rights?|opt[- ]?outs?|gdpr|ccpa|cpra|because|since|under|pursuant)\b)`,
];

/** An out-of-office note says "unable to respond" about the sender's week, not about the request. */
export const AUTOMATIC_SUBJECT =
  /^(?:(?:re|fwd?|aw|tr) ?: ?){0,5}(?:auto(?:matic)?[- ]?(?:reply|response)|out of (?:the )?office)\b/;

/**
 * Said beside an outcome, these undo it: they couldn't tell who was asking,
 * turned the request down, or won't delete the rest. What they can't take off
 * other sites or public records is no such thing. "Exempt" and "does not
 * apply" aren't here either: many letters that confirm a deletion add them.
 */
export const CONTRADICTS = rx`
  \b(?:unable to|cannot|can not|can't|could not|couldn't) (?:verify|authenticate|validate) (?:you|your|the|this)\b
  |\brequests?\b[^.!?;]{0,40}?\b(?:is|was|were|has been|have been) (?:hereby )?(?:refused|denied|declined|rejected)\b
  |\bwe (?:have |must |hereby |therefore ){0,2}(?:refused?|declined?|reject(?:ed)?|den(?:y|ied)) ${ANY_REQUEST}\b
  |\b(?:unable to|cannot|can not|can't|will not|won't|did not|didn't) (?:be able to )?(?:delete|remove|erase) (?:your|this|the (?:rest|remaining|other)|some|certain|all|any)\b(?![^.!?;]{0,100}\b(?:other|third|search engines?|google|public|elsewhere)\b)`;

/* Details they ask for ------------------------------------------------------------------------ */

/** Which details a sentence that asks names. "Reply to this address" and "IP address" are not a postal one. */
export const DETAIL_WORDS: readonly {
  kind: "address" | "phone" | "dob" | "email" | "listing_url" | "device_id";
  pattern: RegExp;
}[] = [
  {
    kind: "address",
    pattern: rx`
      \b(?:mailing|postal|street|home|physical|residential|current|previous|prior|past|full|complete) (?:(?:mailing|postal|street|home) )?address(?:es)?\b
      |(?<!\be-?mail )(?<!\bip )(?<!\bthis )(?<!\bour )(?<!\bweb )\baddress(?:es)?\b(?! (?:above|below)\b)
      |\bpost ?codes?\b|\bpostal codes?\b|\bzip(?: codes?)?\b|\bcity\b`,
  },
  { kind: "phone", pattern: /\b(?:(?:tele)?phone|mobile|cell)(?: ?phone)?(?: numbers?)?\b(?! (?:device|advertising))/ },
  { kind: "dob", pattern: /\b(?:dates? of birth|birth ?dates?|birthday|dob|year of birth|age)\b/ },
  {
    kind: "email",
    pattern: rx`
      (?<!\bthis )(?<!\bour )(?<!\bby )(?<!\bvia )\be-?mail address(?:es)?\b
      |(?:(?<=[,:] )|(?<=\b(?:and|or|your) ))e-?mails?\b(?= *(?:,|$|and\b|or\b))`,
  },
  {
    kind: "listing_url",
    pattern: rx`
      \b(?:links?|urls?|web address(?:es)?) (?:to|of|for) (?:your|the|each|any) (?:[\w-]+ ){0,2}?(?:profiles?|listings?|records?|pages?)\b
      |\b(?:profile|listing|page) (?:urls?|links?)\b|\burls?\b`,
  },
  {
    kind: "device_id",
    pattern: /\b(?:(?:device|advertising|mobile ad(?:vertising)?) (?:ids?|identifiers?)|maid|idfa|gaid|aaid)\b/,
  },
];
/** Details no request should need, or that aren't on the list, so the caller knows the ask isn't only what's named. */
export const OTHER_DETAIL =
  /\b(?:social security|ssn|account (?:number|name|id)|customer (?:number|id)|order number|user ?name|maiden|signature|last (?:four|4)|relationship with|employer|company name|tax|insurance)\b/;

/* Which addresses an outcome covers -------------------------------------------------------------- */

const AN_ADDRESS = piece`(?<![\w.+-])[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,8}`;
/** Lines a mail program wrote: who a quoted letter is from, and where this mail was sent. Neither says what was covered. */
export const NOT_THEIR_WORDS = rx`
  \b(?:from|von|de) ?: *[^:]{0,160}?${AN_ADDRESS}[^:]{0,160}?\b(?:sent|date|to) ?:
  |${AN_ADDRESS}[>\])]{0,3} *wrote ?:
  |\bdon'?t often get e-?mail from ${AN_ADDRESS}
  |\bthis (?:e-?mail|message) (?:was|is|has been) (?:sent|intended|delivered) (?:only )?(?:to|for) ?[<\[(]?${AN_ADDRESS}`;
/** An address written out or masked, as confirmation pages do: j***e@example.com. */
export const MAYBE_MASKED =
  /(?<![\p{L}\p{N}_.+*•-])[\w.+*•-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,8}(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}])/gu;
export const ALL_ADDRESSES = rx`
  \b(?:the |all |each of the |every )?(?:other )?(?:e-?mail )?addresses (?:you (?:named|listed|gave|provided|sent)|in your (?:message|request|letter|email))
  |\ball (?:of )?(?:your|the) (?:e-?mail )?addresses\b
  |\beach (?:e-?mail )?address\b`;
/** "No data associated with your email address" answers for one address. The letter gave a name too. */
export const BY_ONE_EMAIL = rx`
  \b(?:(?:associated|linked|connected|tied|related|relating|registered) (?:with|to)|match(?:es|ing)?|under|for|with|using|by|via|against) (?:only )?
  (?:(?:your|this|that|the) (?:provided |given |supplied )?e-?mail(?: address\b|\b(?! address))|(?:(?:your|this|that|the) e-?mail(?: address)?:? )?[<\[("]?${AN_ADDRESS})`;
export const A_SEARCH = /\b(?:no|not|nothing|none|unable|search(?:ed)?|checked|looked)\b|n't\b/;
export const TO_REACH_THEM = /\b(?:contact|reply|respond|write|reach|questions?|thank(?:s| you))\b/;
/** A reply that speaks of a name, or of everything the letter gave, looked further than one address. */
export const LOOKED_FURTHER = rx`
  \bnames?\b|\bidentifiers?\b
  |\b(?:details|information|data) (?:that )?(?:you(?:'ve| have)? )?(?:provided|gave|supplied|submitted|shared|included)\b
  |\b(?:details|information) (?:in|from) your (?:request|letter|e-?mail|message)\b`;

/**
 * Said beside "your request is complete", these mean another kind of request:
 * a copy of the data, or one that left the data where it was. A stated
 * deletion isn't undone by them.
 */
export const NOT_A_DELETION = rx`
  \b(?:attached|enclosed)\b[^.!?;]{0,80}?\b(?:copy|data|information|report|records?|file)\b
  |\b(?:copy|report|summary) of (?:your|the) (?:personal )?(?:data|information|records?)\b
  |\b(?:request to (?:know|access|correct)|(?:access|disclosure|correction) request|request type:? (?:access|know|disclosure|correction|copy))\b
  |\b(?:not|never|cannot|can't|won't|unable to)\b[^.!?;]{0,30}?\b(?:delete|remove|erase)\b
  |\bwe (?:will |must |may |do )?(?:still |continue to )?(?:hold|keep|retain|have) (?:your|this|the|some|certain) (?:personal )?(?:data|information|records?)\b`;

/* Plain phrases ------------------------------------------------------------------------------ */

/** A phrase and what a reply that holds it means. Looked for as plain text, never run as a pattern. */
export interface ReplyRule {
  meaning: RuleMeaning;
  phrase: string;
}

/** Phrases other people's companies answered with. They read like a person's own rules, after them. */
export const SHARED_PHRASES: readonly (ReplyRule & { id: string })[] = [
  { id: "time-to-verify", meaning: "received", phrase: "please allow sufficient time for our team to verify" },
  { id: "still-reviewed", meaning: "received", phrase: "your request will still be reviewed" },
  { id: "must-fill-form", meaning: "use_form", phrase: "must fill out the following form" },
  { id: "use-webforms", meaning: "use_form", phrase: "you should submit your request using our webforms" },
  { id: "use-request-form", meaning: "use_form", phrase: "please use our online privacy request form" },
  { id: "no-confirmation", meaning: "received", phrase: "does not constitute confirmation" },
  { id: "link-and-form", meaning: "use_form", phrase: "please use this link and submit the form" },
  { id: "replies-not-read", meaning: "received", phrase: "replies to this automated message are not reviewed" },
  { id: "not-a-channel", meaning: "use_form", phrase: "this mailbox is not a designated channel" },
  {
    id: "outside-us",
    meaning: "refused",
    phrase: "does not collect personal information outside of the united states",
  },
  { id: "not-completed", meaning: "received", phrase: "does not confirm that processing has been completed" },
  { id: "no-email-requests", meaning: "use_form", phrase: "we do not accept email as a submission method" },
  { id: "handling-it", meaning: "received", phrase: "we have your message and are handling it" },
  { id: "resubmit-form", meaning: "use_form", phrase: "please resubmit using the form linked in" },
  { id: "has-none", meaning: "no_record", phrase: "has none of the personal data provided" },
  {
    id: "will-fulfill",
    meaning: "received",
    phrase: "we will promptly fulfill your request using the information you provided",
  },
  { id: "hashed-and-deleted", meaning: "done", phrase: "hashed and deleted from our services" },
  { id: "follow-link-to-complete", meaning: "use_form", phrase: "follow the appropriate link below to complete" },
  { id: "designated-methods", meaning: "use_form", phrase: "asking you to use our designated methods" },
];
