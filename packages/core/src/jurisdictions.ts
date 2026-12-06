import { PdError } from "./errors";

/**
 * US states and DC. Arizona and California are enabled; every other state is
 * tracked as a "State plan" issue on GitHub and stays disabled until its plan is done.
 */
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

export const ENABLED_JURISDICTIONS: ReadonlySet<JurisdictionCode> = new Set(["AZ", "CA"]);

/** A state privacy law that gives residents the right to have brokers delete their data. */
export interface PrivacyLaw {
  name: string;
  /** The free-text reason agents and people use on opt-out forms and emails. */
  reason: string;
}

/**
 * Enabled states with a privacy law. A state that isn't here has none, so
 * opt-outs there rest on each site's own policy and never claim a legal right.
 */
export const PRIVACY_LAWS: Partial<Record<JurisdictionCode, PrivacyLaw>> = {
  CA: {
    name: "California Consumer Privacy Act (CCPA)",
    reason:
      "I'm a California resident. Under the California Consumer Privacy Act, I opt out of the sale and sharing of my personal information (Cal. Civ. Code § 1798.120) and ask you to delete it (§ 1798.105).",
  },
};

export const privacyLawOf = (jurisdiction: string): PrivacyLaw | undefined =>
  PRIVACY_LAWS[jurisdiction as JurisdictionCode];

export function listJurisdictions() {
  return Object.entries(JURISDICTIONS).map(([code, name]) => ({
    code,
    name,
    enabled: ENABLED_JURISDICTIONS.has(code as JurisdictionCode),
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
      `${match[1]} isn't supported yet. This version supports ${enabledNames()}.`,
      { code, enabled: [...ENABLED_JURISDICTIONS] },
    );
  }
  return code;
}

/** "Arizona and California": the enabled states, for messages. */
export function enabledNames(): string {
  const names = [...ENABLED_JURISDICTIONS].map((c) => JURISDICTIONS[c]);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "");
}
