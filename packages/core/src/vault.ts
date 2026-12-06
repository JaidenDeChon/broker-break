import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import sodium from "libsodium-wrappers";
import { PdError } from "./errors";

/**
 * The vault key and field encryption.
 *
 * One random 32-byte key protects the household. It lives in a key file
 * outside the data folder (a Compose secret in Docker), so restarts and
 * scheduled runs unlock on their own. The same bytes are shown once as a
 * recovery code. Personal values are sealed with XChaCha20-Poly1305, bound
 * to a context string (like "identifier.value") so a value can't be moved
 * to another column and still decrypt.
 */

const KEY_BYTES = 32;
const FORMAT = "v1";
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export const sodiumReady = sodium.ready;

export function generateKey(): Uint8Array {
  return sodium.randombytes_buf(KEY_BYTES);
}

/** Short, non-secret fingerprint used to detect a wrong key. */
export function keyId(key: Uint8Array): string {
  return sodium.to_hex(sodium.crypto_generichash(8, key, "broker-break.key-id"));
}

/** The database key: a separate subkey, so the field key and the file key never coincide. */
export function databaseKey(key: Uint8Array): Uint8Array {
  return sodium.crypto_kdf_derive_from_key(32, 1, "bbdbfile", key);
}

/* Key file ---------------------------------------------------------- */

export function readKeyFile(path: string): Uint8Array {
  if (!existsSync(path)) {
    throw new PdError("vault_key_missing", `No vault key at ${path}. Run "pd init" first.`, { path });
  }
  return parseKey(readFileSync(path, "utf8"));
}

/** The key file's contents. */
export const keyFileText = (key: Uint8Array) => `${sodium.to_base64(key, sodium.base64_variants.ORIGINAL)}\n`;

export function writeKeyFile(path: string, key: Uint8Array): void {
  if (existsSync(path)) {
    throw new PdError("vault_key_exists", `A vault key already exists at ${path}. Refusing to overwrite it.`, { path });
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, keyFileText(key), { mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
}

export function parseKey(text: string): Uint8Array {
  let key: Uint8Array;
  try {
    key = sodium.from_base64(text.trim(), sodium.base64_variants.ORIGINAL);
  } catch {
    throw new PdError("vault_key_invalid", "The vault key file isn't valid base64.");
  }
  if (key.length !== KEY_BYTES) {
    throw new PdError("vault_key_invalid", `The vault key must be ${KEY_BYTES} bytes.`);
  }
  return key;
}

/* Recovery code ------------------------------------------------------ */

/**
 * The key as 52 Crockford base32 characters plus a 4-character checksum,
 * in groups of four: easy to read aloud and to paste into a password manager.
 */
export function toRecoveryCode(key: Uint8Array): string {
  const body = base32(key);
  const check = base32(sodium.crypto_generichash(16, key, "broker-break.recovery")).slice(0, 4);
  return (body + check).match(/.{1,4}/g)!.join("-");
}

export function fromRecoveryCode(code: string): Uint8Array {
  const clean = code
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/[OI L]/g, (c) => (c === "O" ? "0" : "1"));
  if (clean.length !== 56) {
    throw new PdError("recovery_code_invalid", "A recovery code has 56 characters (14 groups of 4).");
  }
  const key = unbase32(clean.slice(0, 52)).slice(0, KEY_BYTES);
  if (toRecoveryCode(key).replace(/-/g, "") !== clean) {
    throw new PdError("recovery_code_invalid", "That recovery code doesn't check out. Look for a typo.");
  }
  return key;
}

function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += CROCKFORD[(value << (5 - bits)) & 31];
  return out;
}

function unbase32(text: string): Uint8Array {
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of text) {
    const v = CROCKFORD.indexOf(ch);
    if (v < 0) throw new PdError("recovery_code_invalid", `"${ch}" isn't a valid recovery code character.`);
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

/* Field encryption --------------------------------------------------- */

export class Vault {
  readonly id: string;
  readonly #key: Uint8Array;

  constructor(key: Uint8Array) {
    if (key.length !== KEY_BYTES) throw new PdError("vault_key_invalid", `The vault key must be ${KEY_BYTES} bytes.`);
    this.#key = key;
    this.id = keyId(key);
  }

  seal(plaintext: string, context: string): string {
    const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
    const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, context, null, nonce, this.#key);
    const packed = new Uint8Array(nonce.length + ct.length);
    packed.set(nonce);
    packed.set(ct, nonce.length);
    return `${FORMAT}.${sodium.to_base64(packed, sodium.base64_variants.URLSAFE_NO_PADDING)}`;
  }

  /**
   * Keyed hash for lookups (like "have we seen this listing URL?") without
   * storing the value. Same input and context, same hash; unreadable without the key.
   */
  hash(value: string, context: string): string {
    return sodium.to_hex(sodium.crypto_generichash(32, `${context}\0${value}`, this.#key));
  }

  /** Binary variant for evidence files: nonce followed by ciphertext. */
  sealBytes(data: Uint8Array, context: string): Uint8Array {
    const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
    const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(data, context, null, nonce, this.#key);
    const packed = new Uint8Array(nonce.length + ct.length);
    packed.set(nonce);
    packed.set(ct, nonce.length);
    return packed;
  }

  openBytes(packed: Uint8Array, context: string): Uint8Array {
    const n = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
    try {
      return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
        null,
        packed.slice(n),
        context,
        packed.slice(0, n),
        this.#key,
      );
    } catch {
      throw new PdError("vault_decrypt_failed", "Couldn't decrypt a stored file. Is this the right vault key?");
    }
  }

  open(sealed: string, context: string): string {
    const [format, payload] = sealed.split(".");
    if (format !== FORMAT || !payload) throw new PdError("vault_format", "Unknown encrypted value format.");
    const packed = sodium.from_base64(payload, sodium.base64_variants.URLSAFE_NO_PADDING);
    const n = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
    try {
      return sodium.to_string(
        sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
          null,
          packed.slice(n),
          context,
          packed.slice(0, n),
          this.#key,
        ),
      );
    } catch {
      throw new PdError("vault_decrypt_failed", "Couldn't decrypt a stored value. Is this the right vault key?");
    }
  }
}
