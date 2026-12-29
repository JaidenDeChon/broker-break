import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import type { Context } from "./context";
import { PdError } from "./errors";
import { newId } from "./ids";

const MAX_BYTES = 25 * 1024 * 1024;

/**
 * Encrypts an evidence file (screenshot or HTML snapshot) into the data
 * folder and returns its path relative to it. The original is left alone;
 * agents should write evidence to a temporary folder and delete it after.
 * With `runDir`, only a file in that folder is taken (see requireRunFile).
 */
export function storeEvidence(ctx: Context, sourcePath: string, ownerId: string, runDir?: string): string {
  // Don't echo the path: agents may name files after the person.
  if (!existsSync(sourcePath)) throw new PdError("evidence_missing", "An evidence file doesn't exist.");
  requireRunFile(sourcePath, runDir);
  const size = statSync(sourcePath).size;
  if (size > MAX_BYTES) throw new PdError("evidence_too_large", "Evidence files are limited to 25 MB.");
  return storeEvidenceBytes(ctx, readFileSync(sourcePath), extname(sourcePath), ownerId);
}

/**
 * An agent names its files by path, and a page may have told it which. In a
 * run with a folder of its own, a file has to really be in that folder, links
 * followed, so nothing else on the machine is ever read, kept or sent on.
 */
export function requireRunFile(path: string, runDir: string | undefined) {
  if (runDir === undefined) return;
  if (!realpathSync(path).startsWith(realpathSync(runDir) + sep)) {
    throw new PdError("file_outside_run", "Files have to be in this run's output folder. Save the screenshot there.");
  }
}

/** Like storeEvidence, for bytes already in memory (an upload). `ext` is like ".jpg". */
export function storeEvidenceBytes(ctx: Context, bytes: Uint8Array, ext: string, ownerId: string): string {
  if (bytes.byteLength > MAX_BYTES) throw new PdError("evidence_too_large", "Evidence files are limited to 25 MB.");
  const dir = join(ctx.paths.dataDir, "evidence", ownerId);
  mkdirSync(dir, { recursive: true });
  const safeExt = ext.toLowerCase().replace(/[^.a-z0-9]/g, "") || ".bin";
  const target = join(
    dir,
    `${new Date().toISOString().replace(/[:.]/g, "-")}-${newId("msg").slice(4)}${safeExt}.sealed`,
  );
  writeFileSync(target, ctx.vault.sealBytes(bytes, `evidence:${ownerId}`), { mode: 0o600 });
  return relative(ctx.paths.dataDir, target);
}

function evidenceFile(ctx: Context, storedPath: string): string {
  const root = join(ctx.paths.dataDir, "evidence") + sep;
  const full = resolve(ctx.paths.dataDir, storedPath);
  if (!full.startsWith(root)) throw new PdError("evidence_path", "Bad evidence path.");
  return full;
}

export function readEvidence(ctx: Context, storedPath: string, ownerId: string): Uint8Array {
  return ctx.vault.openBytes(readFileSync(evidenceFile(ctx, storedPath)), `evidence:${ownerId}`);
}

export function removeEvidence(ctx: Context, storedPath: string): void {
  rmSync(evidenceFile(ctx, storedPath), { force: true });
}

/** Removes every sealed file stored for one owner (a listing, request or person). */
export function removeEvidenceFor(ctx: Context, ownerId: string): void {
  if (!/^[a-z]+_[a-z0-9]+$/i.test(ownerId)) return;
  rmSync(join(ctx.paths.dataDir, "evidence", ownerId), { recursive: true, force: true });
}
