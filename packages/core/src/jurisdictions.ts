import { PdError } from "./errors";

/**
 * US states and DC. v1 enables Arizona only; every other state is tracked
 * as a "State plan" issue on GitHub and stays disabled until its plan is done.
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

export const ENABLED_JURISDICTIONS: ReadonlySet<JurisdictionCode> = new Set(["AZ"]);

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
      `${match[1]} isn't supported yet. Only Arizona is enabled in this version.`,
      { code, enabled: [...ENABLED_JURISDICTIONS] },
    );
  }
  return code;
}
