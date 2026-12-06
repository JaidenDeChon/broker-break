import { PdError } from "./errors";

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

/**
 * Every state and DC. People in a state without a privacy law (like Arizona)
 * get opt-outs under each site's own policy. The set stays so a state can be
 * switched off again if that's ever needed.
 */
export const ENABLED_JURISDICTIONS: ReadonlySet<JurisdictionCode> = new Set(
  Object.keys(JURISDICTIONS) as JurisdictionCode[],
);

export const privacyLawOf = (jurisdiction: string): PrivacyLaw | undefined =>
  PRIVACY_LAWS[jurisdiction as JurisdictionCode];

export function listJurisdictions() {
  return Object.entries(JURISDICTIONS).map(([code, name]) => ({
    code,
    name,
    enabled: ENABLED_JURISDICTIONS.has(code as JurisdictionCode),
    privacyLaw: PRIVACY_LAWS[code as JurisdictionCode]?.name ?? null,
  }));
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
