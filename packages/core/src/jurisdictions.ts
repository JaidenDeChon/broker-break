import { PdError } from "./errors";
import { findPlace, lawAbroad, PLACES, placeOf } from "./places";

/** US states and DC. All are enabled; the ones with a privacy law are in PRIVACY_LAWS. */
export const JURISDICTIONS = {
  AL: "Alabama",
  AK: "Alaska",
  AZ: "Arizona",
  AR: "Arkansas",
  CA: "California",
  CO: "Colorado",
  CT: "Connecticut",
  DE: "Delaware",
  DC: "District of Columbia",
  FL: "Florida",
  GA: "Georgia",
  HI: "Hawaii",
  ID: "Idaho",
  IL: "Illinois",
  IN: "Indiana",
  IA: "Iowa",
  KS: "Kansas",
  KY: "Kentucky",
  LA: "Louisiana",
  ME: "Maine",
  MD: "Maryland",
  MA: "Massachusetts",
  MI: "Michigan",
  MN: "Minnesota",
  MS: "Mississippi",
  MO: "Missouri",
  MT: "Montana",
  NE: "Nebraska",
  NV: "Nevada",
  NH: "New Hampshire",
  NJ: "New Jersey",
  NM: "New Mexico",
  NY: "New York",
  NC: "North Carolina",
  ND: "North Dakota",
  OH: "Ohio",
  OK: "Oklahoma",
  OR: "Oregon",
  PA: "Pennsylvania",
  RI: "Rhode Island",
  SC: "South Carolina",
  SD: "South Dakota",
  TN: "Tennessee",
  TX: "Texas",
  UT: "Utah",
  VT: "Vermont",
  VA: "Virginia",
  WA: "Washington",
  WV: "West Virginia",
  WI: "Wisconsin",
  WY: "Wyoming",
} as const;

export type JurisdictionCode = keyof typeof JURISDICTIONS;

/** A state law that lets residents opt out of the sale of their data. */
export interface PrivacyLaw {
  name: string;
  /** Catalog categories the law reaches, when it covers only some kinds of site (Nevada: data brokers). */
  categories?: readonly string[];
  /** The free-text reason agents and people use on opt-out forms and emails. */
  reason: string;
}

/**
 * State consumer privacy laws in effect, with their codified citations
 * (checked Dec 2026). Each one lets residents opt out of the sale of their
 * personal data, so the reason cites the law for that and only asks for
 * deletion: in some states (Iowa, Utah) the right to delete covers only data
 * the person gave the business, and others let a broker answer a deletion
 * request for bought data with an opt-out. All exempt publicly available
 * information and small businesses. Oklahoma and Louisiana (Jan 2027),
 * Alabama (May 2027) and Vermont (Jan 2028) go here once in effect.
 * Florida's law only reaches very large tech companies, so it isn't here.
 */
const STATE_LAWS: Partial<Record<JurisdictionCode, [name: string, cite: string]>> = {
  CO: ["Colorado Privacy Act", "C.R.S. § 6-1-1301 et seq."],
  CT: ["Connecticut Data Privacy Act", "Conn. Gen. Stat. § 42-515 et seq."],
  DE: ["Delaware Personal Data Privacy Act", "Del. Code tit. 6, ch. 12D"],
  IA: ["Iowa Consumer Data Protection Act", "Iowa Code ch. 715D"],
  IN: ["Indiana Consumer Data Protection Act", "Ind. Code § 24-15-1-1 et seq."],
  KY: ["Kentucky Consumer Data Protection Act", "KRS 367.3611 et seq."],
  MD: ["Maryland Online Data Privacy Act", "Md. Code, Com. Law § 14-4701 et seq."],
  MN: ["Minnesota Consumer Data Privacy Act", "Minn. Stat. § 325M.10 et seq."],
  MT: ["Montana Consumer Data Privacy Act", "Mont. Code Ann. § 30-14-2801 et seq."],
  NE: ["Nebraska Data Privacy Act", "Neb. Rev. Stat. § 87-1101 et seq."],
  NH: ["New Hampshire Privacy Act", "RSA ch. 507-H"],
  NJ: ["New Jersey Data Privacy Act", "N.J.S.A. 56:8-166.4 et seq."],
  OR: ["Oregon Consumer Privacy Act", "ORS 646A.570 et seq."],
  RI: ["Rhode Island Data Transparency and Privacy Protection Act", "R.I. Gen. Laws ch. 6-48.1"],
  TN: ["Tennessee Information Protection Act", "Tenn. Code Ann. § 47-18-3201 et seq."],
  TX: ["Texas Data Privacy and Security Act", "Tex. Bus. & Com. Code ch. 541"],
  UT: ["Utah Consumer Privacy Act", "Utah Code § 13-61-101 et seq."],
  VA: ["Virginia Consumer Data Protection Act", "Va. Code § 59.1-575 et seq."],
};

/**
 * States with a law to cite. A state that isn't here has none, so opt-outs
 * there rest on each site's own policy and never claim a legal right.
 */
export const PRIVACY_LAWS: Partial<Record<JurisdictionCode, PrivacyLaw>> = {
  CA: {
    name: "California Consumer Privacy Act (CCPA)",
    reason:
      "I'm a California resident. Under the California Consumer Privacy Act, I opt out of the sale and sharing of my personal information (Cal. Civ. Code § 1798.120) and ask you to delete it (§ 1798.105).",
  },
  // Not a full privacy law: Nevada residents can only stop data brokers from selling their data.
  NV: {
    name: "Nevada's online privacy law (NRS 603A.300 to 603A.360)",
    // Only businesses that mainly buy and sell data about people they don't deal with.
    categories: ["people_search", "background_check", "public_records", "marketing", "b2b"],
    reason:
      "I live in Nevada. Under NRS 603A.346, I direct you not to make any sale of covered information about me. Please also delete the personal data you hold about me.",
  },
  ...Object.fromEntries(
    Object.entries(STATE_LAWS).map(([code, [name, cite]]) => [
      code,
      {
        name,
        reason: `I live in ${JURISDICTIONS[code as JurisdictionCode]}. Under the ${name} (${cite}), I opt out of the sale of my personal data. Please also delete the personal data you hold about me.`,
      },
    ]),
  ),
};

/** Where someone complains about a company that didn't act, and how long the law gives the company first. */
export interface Enforcement {
  regulator: string;
  /** The regulator's own complaint page. */
  page: string;
  /** Days a company has to answer, from the day it gets the request. */
  answerDays: number;
}

const ANSWER_DAYS = 45;
const IOWA_ANSWER_DAYS = 90;
const ENFORCERS: Partial<Record<JurisdictionCode, [regulator: string, page: string]>> = {
  CA: ["the California Privacy Protection Agency", "https://cppa.ca.gov/webapplications/complaint"],
  CO: ["the Colorado Attorney General", "https://coag.gov/file-complaint/"],
  CT: ["the Connecticut Attorney General", "https://portal.ct.gov/ag/common/complaint-form-landing-page"],
  DE: ["the Delaware Department of Justice", "https://attorneygeneral.delaware.gov/fraud/privacy-complaint-form/"],
  IA: [
    "the Iowa Attorney General",
    "https://www.iowaattorneygeneral.gov/for-consumers/file-a-consumer-complaint/complaint-form",
  ],
  IN: [
    "the Indiana Attorney General",
    "https://www.in.gov/attorneygeneral/consumer-protection-division/file-a-complaint/",
  ],
  KY: [
    "the Kentucky Attorney General",
    "https://www.ag.ky.gov/Resources/Consumer-Resources/Consumers/Pages/Consumer-Complaints.aspx",
  ],
  MD: [
    "the Maryland Attorney General's Consumer Protection Division",
    "https://oag.maryland.gov/i-need-to/Pages/business-complaints.aspx",
  ],
  MN: ["the Minnesota Attorney General", "https://www.ag.state.mn.us/Data-Privacy/Complaint/"],
  MT: [
    "the Montana Office of Consumer Protection",
    "https://dojmt.gov/office-of-consumer-protection/montana-consumer-data-privacy/",
  ],
  NE: ["the Nebraska Attorney General", "https://protectthegoodlife.nebraska.gov/data-privacy-homepage"],
  NH: [
    "the New Hampshire Attorney General",
    "https://www.doj.nh.gov/citizens/consumer-protection-antitrust-bureau/consumer-complaints",
  ],
  NJ: [
    "the New Jersey Division of Consumer Affairs",
    "https://www.njconsumeraffairs.gov/Pages/Consumer-Complaints.aspx",
  ],
  OR: [
    "the Oregon Department of Justice",
    "https://www.doj.state.or.us/consumer-protection/id-theft-data-breaches/privacy/",
  ],
  RI: ["the Rhode Island Attorney General", "https://riag.ri.gov/forms/consumer-complaint"],
  TN: [
    "the Tennessee Attorney General",
    "https://www.tn.gov/attorneygeneral/working-for-tennessee/consumer/file-a-complaint.html",
  ],
  TX: [
    "the Texas Attorney General",
    "https://www.texasattorneygeneral.gov/consumer-protection/file-consumer-complaint",
  ],
  UT: ["the Utah Division of Consumer Protection", "https://commerce.utah.gov/dcp/ucpa/"],
  VA: ["the Virginia Attorney General", "https://www.oag.state.va.us/consumercomplaintform/start"],
};

/**
 * Who enforces a state's privacy law. The pages come from f-ck_data_brokers
 * (MIT, see THIRD_PARTY_NOTICES.md). Nevada's narrower law isn't here, and a
 * state without a law has nobody to complain to under one.
 */
export function enforcementOf(jurisdiction: string): Enforcement | undefined {
  const abroad = placeOf(jurisdiction)?.regulator;
  if (abroad) return { regulator: abroad.name, page: abroad.page, answerDays: abroad.answerDays };
  const found = ENFORCERS[jurisdiction as JurisdictionCode];
  return (
    found && {
      regulator: found[0],
      page: found[1],
      answerDays: jurisdiction === "IA" ? IOWA_ANSWER_DAYS : ANSWER_DAYS,
    }
  );
}

/**
 * Every state and DC. People in a state without a privacy law (like Arizona)
 * get opt-outs under each site's own policy. The set stays so a state can be
 * switched off again if that's ever needed.
 */
export const ENABLED_JURISDICTIONS: ReadonlySet<JurisdictionCode> = new Set(
  Object.keys(JURISDICTIONS) as JurisdictionCode[],
);

export const privacyLawOf = (jurisdiction: string): PrivacyLaw | undefined =>
  PRIVACY_LAWS[jurisdiction as JurisdictionCode] ?? lawAbroad(jurisdiction);

/** Everywhere someone can live: the US states first, then other countries. */
export function listJurisdictions() {
  return [
    ...Object.entries(JURISDICTIONS).map(([code, name]) => ({
      code,
      name,
      abroad: false,
      enabled: ENABLED_JURISDICTIONS.has(code as JurisdictionCode),
      privacyLaw: PRIVACY_LAWS[code as JurisdictionCode]?.name ?? null,
    })),
    ...PLACES.map(({ code, name, law }) => ({
      code,
      name,
      abroad: true,
      enabled: true,
      privacyLaw: law?.name ?? null,
    })),
  ];
}

/** Where someone lives, as a code or name: a US state, or a country. A name both have, like Georgia, is the state. */
export function requireHome(input: string): string {
  try {
    return requireEnabledJurisdiction(input);
  } catch (e) {
    const place = findPlace(input);
    if (place) return place.code;
    if (e instanceof PdError && e.code === "unknown_jurisdiction") {
      throw new PdError(e.code, `"${input}" is not a US state, DC or a country on the list.`);
    }
    throw e;
  }
}

/** Accepts a code ("az") or a name ("Arizona") and returns an enabled code. */
export function requireEnabledJurisdiction(input: string): JurisdictionCode {
  const needle = input.trim().toLowerCase();
  const match = Object.entries(JURISDICTIONS).find(
    ([code, name]) => code.toLowerCase() === needle || name.toLowerCase() === needle,
  );
  if (!match) {
    throw new PdError("unknown_jurisdiction", `"${input}" is not a US state or DC.`);
  }
  const code = match[0] as JurisdictionCode;
  if (!ENABLED_JURISDICTIONS.has(code)) {
    throw new PdError(
      "jurisdiction_disabled",
      `${match[1]} isn't supported yet. This version supports ${[...ENABLED_JURISDICTIONS].sort().join(", ")}.`,
      { code, enabled: [...ENABLED_JURISDICTIONS] },
    );
  }
  return code;
}
