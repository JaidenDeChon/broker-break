import placesData from "../data/places.json";

/**
 * Where people outside the US live: a country, or a part of one with its own
 * privacy law. Codes start with "int-", so Germany (int-de) is never mistaken
 * for Delaware (DE). The US states are in jurisdictions.ts.
 *
 * The laws, what each letter asks under them and where to complain come from
 * f-ck_data_brokers (MIT), see THIRD_PARTY_NOTICES.md. A place without a law
 * that gives a right to this has none here, so its letters claim none.
 */

export interface Place {
  code: string;
  name: string;
  /** In the European Economic Area, where the GDPR is the law. */
  eea?: boolean;
  /** Its privacy law, and what a letter asks for under it. */
  law?: { name: string; request: string };
  /** Who takes complaints, and how many days a company gets first. */
  regulator?: { name: string; page: string; answerDays: number };
  /** The language letters to its own companies are also written in. */
  language?: string;
}

const PREFIX = "int-";
/** The key for words written under the GDPR, shared by every EEA country (data/letters-native.json). */
export const EEA = "eea";

export const PLACES = placesData.places as Place[];
const byCode = new Map(PLACES.map((p) => [p.code, p]));

/** Whether someone's place is outside the US. */
export const isAbroad = (code: string) => code.startsWith(PREFIX);
export const placeOf = (code: string) => byCode.get(code);

/** A place by its code ("int-de") or its name ("Germany"). */
export function findPlace(input: string): Place | undefined {
  const needle = input.trim().toLowerCase();
  return byCode.get(needle) ?? PLACES.find((p) => p.name.toLowerCase() === needle);
}

/** Countries that take "the" inside a sentence. */
const WITH_THE = new Set([
  "Central African Republic",
  "Comoros",
  "Czech Republic",
  "Dominican Republic",
  "Gambia",
  "Isle of Man",
  "Maldives",
  "Marshall Islands",
  "Netherlands",
  "Philippines",
  "Seychelles",
  "Solomon Islands",
  "United Arab Emirates",
  "United Kingdom",
]);

/** "the United Kingdom", "Quebec, Canada", "Germany". */
function inSentence(name: string) {
  const [country, part] = name.split(", ");
  if (country === "Canada") return part === "Quebec" ? "Quebec, Canada" : "Canada";
  return WITH_THE.has(name) ? `the ${name}` : name;
}

/** What someone writes under their country's law, and what they ask if it turns out not to cover the company. */
export function lawAbroad(code: string) {
  const place = placeOf(code);
  if (!place?.law) return undefined;
  return {
    name: place.law.name,
    reason: `I live in ${inSentence(place.name)}. ${place.law.request} If this law doesn't cover you, please delete my personal information and stop selling, sharing and showing it under your own privacy policy.`,
  };
}
