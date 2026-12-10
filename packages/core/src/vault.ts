import { argon2Sync } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import sodium from "libsodium-wrappers";
import type { Paths } from "./config";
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

/* Passphrase mode ----------------------------------------------------- */

/*
 * Optional, off by default: the key file holds the key sealed with a key
 * derived from a passphrase (Argon2id), so the file alone opens nothing.
 * After each start a person runs "pd vault unlock", which puts the plain key
 * in memory (a tmpfs) for the app and its agents until the container stops.
 * The recovery code is the same key, so it still works.
 */

const LOCKED_PREFIX = "pd-locked-key.v1:";
const LOCK_CONTEXT = "broker-break.locked-key.v1";
/** Argon2id at 64 MiB and 3 passes (RFC 9106's second setting, with one lane). */
const ARGON = { memory: 65_536, passes: 3, parallelism: 1 };
const MIN_PASSPHRASE = 12;

interface LockedKey {
  /** keyId of the sealed key: tells a stale unlocked copy apart, without the passphrase. */
  id: string;
  salt: string;
  memory: number;
  passes: number;
  parallelism: number;
  sealed: string;
}

export const isLockedKeyText = (text: string) => text.trim().startsWith(LOCKED_PREFIX);

function stretch(passphrase: string, l: Pick<LockedKey, "salt" | "memory" | "passes" | "parallelism">) {
  return new Uint8Array(
    argon2Sync("argon2id", {
      message: passphrase.normalize("NFC"),
      nonce: Buffer.from(l.salt, "base64"),
      memory: l.memory,
      passes: l.passes,
      parallelism: l.parallelism,
      tagLength: KEY_BYTES,
    }),
  );
}

function readLocked(text: string): LockedKey {
  try {
    const l = JSON.parse(Buffer.from(text.trim().slice(LOCKED_PREFIX.length), "base64").toString("utf8")) as LockedKey;
    // Bounds, so a tampered file can't make unlocking use gigabytes or skip the work.
    if (
      typeof l.id === "string" &&
      typeof l.salt === "string" &&
      Buffer.from(l.salt, "base64").length === 16 &&
      typeof l.sealed === "string" &&
      Number.isInteger(l.memory) &&
      l.memory >= 19_456 &&
      l.memory <= 1_048_576 &&
      Number.isInteger(l.passes) &&
      l.passes >= 1 &&
      l.passes <= 10 &&
      Number.isInteger(l.parallelism) &&
      l.parallelism >= 1 &&
      l.parallelism <= 4
    ) {
      return l;
    }
  } catch {}
  throw new PdError("vault_key_invalid", "The locked key file is damaged.");
}

/** The key file's contents in passphrase mode. */
export function lockKey(key: Uint8Array, passphrase: string): string {
  if ([...passphrase].length < MIN_PASSPHRASE) {
    throw new PdError("passphrase_too_short", `Use a passphrase of at least ${MIN_PASSPHRASE} characters.`);
  }
  const head = { id: keyId(key), salt: Buffer.from(sodium.randombytes_buf(16)).toString("base64"), ...ARGON };
  const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    key,
    LOCK_CONTEXT + head.id,
    null,
    nonce,
    stretch(passphrase, head),
  );
  const sealed = Buffer.concat([nonce, ct]).toString("base64");
  return `${LOCKED_PREFIX}${Buffer.from(JSON.stringify({ ...head, sealed })).toString("base64")}\n`;
}

export function unlockKey(text: string, passphrase: string): Uint8Array {
  const l = readLocked(text);
  const packed = Buffer.from(l.sealed, "base64");
  const n = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
  const stretched = stretch(passphrase, l);
  let key: Uint8Array;
  try {
    key = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      packed.subarray(n),
      LOCK_CONTEXT + l.id,
      packed.subarray(0, n),
      stretched,
    );
  } catch {
    throw new PdError("wrong_passphrase", "That passphrase doesn't unlock this key.");
  }
  if (key.length !== KEY_BYTES || keyId(key) !== l.id)
    throw new PdError("vault_key_invalid", "The locked key file is damaged.");
  return key;
}

const readKeyText = (path: string) => {
  if (!existsSync(path)) {
    throw new PdError("vault_key_missing", `No vault key at ${path}. Run "pd init" first.`, { path });
  }
  return readFileSync(path, "utf8");
};

/**
 * The vault key, whichever way it's kept: the key file itself, or in
 * passphrase mode the copy "pd vault unlock" left in memory.
 */
export function readKey(paths: Paths): Uint8Array {
  const text = readKeyText(paths.keyFile);
  if (!isLockedKeyText(text)) return parseKey(text);
  const { id } = readLocked(text);
  const copy = paths.unlockedKeyFile;
  if (copy && existsSync(copy)) {
    const key = parseKey(readFileSync(copy, "utf8"));
    if (keyId(key) === id) return key;
  }
  throw new PdError(
    "vault_locked",
    'The vault key is locked with a passphrase. Unlock it with "pd vault unlock" (in Docker: docker compose exec app pd vault unlock).',
  );
}

/** Keeps the unlocked key in memory for the app and its agents until the container stops. */
export function unlockVault(paths: Paths, passphrase: string): { unlocked: true; keyId: string } {
  const text = readKeyText(paths.keyFile);
  if (!isLockedKeyText(text))
    throw new PdError("not_locked", "The vault key has no passphrase; there's nothing to unlock.");
  if (!paths.unlockedKeyFile) throw new PdError("invalid_args", "PD_UNLOCKED_KEY_FILE isn't set.");
  const key = unlockKey(text, passphrase);
  writePrivate(paths.unlockedKeyFile, keyFileText(key));
  return { unlocked: true, keyId: keyId(key) };
}

/** Whether a recovery code is this install's (by key id); refuses a typo or another install's code. */
export function checkRecoveryCode(code: string, id: string): Uint8Array {
  const key = fromRecoveryCode(code);
  if (keyId(key) !== id) throw new PdError("wrong_recovery_code", "That recovery code is for a different install.");
  return key;
}

/** The same, with the recovery code in place of a forgotten passphrase. */
export function unlockWithRecoveryCode(paths: Paths, code: string): { unlocked: true; keyId: string } {
  const text = readKeyText(paths.keyFile);
  if (!isLockedKeyText(text))
    throw new PdError("not_locked", "The vault key has no passphrase; there's nothing to unlock.");
  if (!paths.unlockedKeyFile) throw new PdError("invalid_args", "PD_UNLOCKED_KEY_FILE isn't set.");
  const key = checkRecoveryCode(code, readLocked(text).id);
  writePrivate(paths.unlockedKeyFile, keyFileText(key));
  return { unlocked: true, keyId: keyId(key) };
}

/**
 * Writes into a folder only this user can reach (refusing one someone else
 * made or a link), through a new file renamed into place, so an existing
 * file or link at the path never receives the key.
 */
function writePrivate(path: string, text: string) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const d = lstatSync(dir);
  const uid = process.getuid?.();
  if (!d.isDirectory() || (uid !== undefined && d.uid !== uid) || (d.mode & 0o077) !== 0) {
    throw new PdError("unsafe_path", `${dir} has to be a folder only this user can open (mode 700).`, { dir });
  }
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
}

/**
 * Drops the unlocked copy. New commands and agent runs stop working at once;
 * services already running keep their key until they restart.
 */
export function forgetUnlocked(paths: Paths): { locked: boolean } {
  if (paths.unlockedKeyFile) rmSync(paths.unlockedKeyFile, { force: true });
  return { locked: isLockedKeyText(readKeyText(paths.keyFile)) };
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
