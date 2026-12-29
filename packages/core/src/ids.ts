const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** Short, typeable ids like "per_7k2m9q4x1c": easy for agents and people to pass around. */
export function newId(
  prefix:
    | "per"
    | "idf"
    | "scn"
    | "lst"
    | "req"
    | "opt"
    | "cnf"
    | "tsk"
    | "msg"
    | "dsc"
    | "wch"
    | "drf"
    | "agt"
    | "run"
    | "eml"
    | "cas",
): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  let out = "";
  for (const b of bytes) out += ALPHABET[b & 31];
  return `${prefix}_${out}`;
}
