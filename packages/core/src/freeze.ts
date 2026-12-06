import { audit, requirePerson } from "./audit";
import type { Context } from "./context";
import { PdError } from "./errors";
import { getPerson } from "./people";
import { getSetting, setSetting } from "./settings";

/**
 * Credit freezes. A freeze stops new credit being opened in a person's name,
 * which data brokers' records make easier to attempt. Only the person can
 * place one, with each bureau, so this is a guide plus a checklist of which
 * bureaus they've done. Freezing and lifting are free: by US law (since 2018)
 * at the three nationwide bureaus, and by their own policies at the others.
 */

export interface Bureau {
  id: string;
  name: string;
  url: string;
  phone?: string;
  /** What the bureau's reports are used for. */
  covers: string;
  /** The three nationwide bureaus every lender checks; the rest are worth doing after. */
  core: boolean;
}

export const BUREAUS: readonly Bureau[] = [
  {
    id: "equifax",
    name: "Equifax",
    url: "https://www.equifax.com/personal/credit-report-services/",
    phone: "800-685-1111",
    covers: "Credit cards, loans and most other credit",
    core: true,
  },
  {
    id: "experian",
    name: "Experian",
    url: "https://www.experian.com/freeze/center.html",
    phone: "888-397-3742",
    covers: "Credit cards, loans and most other credit",
    core: true,
  },
  {
    id: "transunion",
    name: "TransUnion",
    url: "https://www.transunion.com/credit-help",
    phone: "888-909-8872",
    covers: "Credit cards, loans and most other credit",
    core: true,
  },
  {
    id: "innovis",
    name: "Innovis",
    url: "https://www.innovis.com/personal/securityFreeze",
    covers: "Some lenders and identity checks",
    core: false,
  },
  {
    id: "nctue",
    name: "NCTUE",
    url: "https://www.exchangeservicecenter.com/Freeze/",
    covers: "Phone, TV and utility accounts",
    core: false,
  },
  {
    id: "chexsystems",
    name: "ChexSystems",
    url: "https://www.chexsystems.com/security-freeze/information",
    covers: "Opening bank and checking accounts",
    core: false,
  },
];

const key = (bureau: string) => `freeze.${bureau}`;

function bureauOf(id: string): Bureau {
  const b = BUREAUS.find((x) => x.id === id);
  if (!b) throw new PdError("unknown_bureau", `bureau is one of ${BUREAUS.map((x) => x.id).join(", ")}.`);
  return b;
}

/** Which bureaus each person has frozen, and when they said so. */
export function freezeStatus(ctx: Context, personId: string) {
  getPerson(ctx, personId, { reveal: false });
  return BUREAUS.map((b) => ({ ...b, frozenAt: getSetting<string>(ctx.db, key(b.id), personId) || null }));
}

/** Records that a person froze (or lifted for good) their file at one bureau. Only people record this. */
export function setFrozen(ctx: Context, personId: string, bureau: string, frozen: boolean, now = new Date()) {
  requirePerson(ctx.actor, "record a credit freeze");
  bureauOf(bureau);
  getPerson(ctx, personId, { reveal: false });
  setSetting(ctx.db, key(bureau), frozen ? now.toISOString() : "", personId);
  audit(ctx.db, ctx.actor, frozen ? "freeze.set" : "freeze.clear", "person", personId, { bureau });
  return freezeStatus(ctx, personId);
}
