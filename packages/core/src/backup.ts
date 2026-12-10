import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { audit, requirePerson } from "./audit";
import { dbFile, type Paths } from "./config";
import type { Context } from "./context";
import { PdError } from "./errors";
import { currentRun } from "./run-log";
import { readKey, sodiumReady, Vault } from "./vault";

/**
 * One encrypted archive of everything: a consistent copy of the database
 * (VACUUM INTO keeps it encrypted with the same key) plus the sealed
 * evidence files, all sealed again as one blob with the vault key. Restoring
 * needs the same key file or recovery code.
 *
 * The archive is built in memory, so a backup needs free memory of about
 * twice the data folder's size. That's fine for a household's data; a very
 * large evidence folder would want streaming instead.
 */

const MAGIC = Buffer.from("BROKERBREAK-BACKUP-1\n");
const CONTEXT = "backup.archive";

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : e.isFile() ? [join(dir, e.name)] : [],
  );
}

function pack(entries: { path: string; data: Uint8Array }[]): Uint8Array {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const name = Buffer.from(e.path);
    const head = Buffer.alloc(12);
    head.writeUInt32BE(name.length, 0);
    head.writeBigUInt64BE(BigInt(e.data.length), 4);
    parts.push(head, name, Buffer.from(e.data));
  }
  return Buffer.concat(parts);
}

function unpack(buf: Uint8Array): { path: string; data: Uint8Array }[] {
  const b = Buffer.from(buf);
  const out: { path: string; data: Uint8Array }[] = [];
  let at = 0;
  while (at < b.length) {
    if (at + 12 > b.length) throw new PdError("not_a_backup", "The backup is cut short.");
    const nameLen = b.readUInt32BE(at);
    const dataLen = Number(b.readBigUInt64BE(at + 4));
    at += 12;
    if (at + nameLen + dataLen > b.length) throw new PdError("not_a_backup", "The backup is cut short.");
    const path = b.subarray(at, at + nameLen).toString();
    at += nameLen;
    out.push({ path, data: b.subarray(at, at + dataLen) });
    at += dataLen;
  }
  return out;
}

/** Builds the archive in memory. The data stays usable while it runs. */
export function createBackup(ctx: Context): Uint8Array {
  const tmp = join(ctx.paths.dataDir, `.backup-${process.pid}-${Date.now()}.db`);
  try {
    ctx.db.$client.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    const evidence = walk(join(ctx.paths.dataDir, "evidence")).map((f) => ({
      path: relative(ctx.paths.dataDir, f).split(sep).join("/"),
      data: readFileSync(f),
    }));
    const payload = pack([{ path: "broker-break.db", data: readFileSync(tmp) }, ...evidence]);
    const sealed = Buffer.concat([MAGIC, Buffer.from(ctx.vault.sealBytes(payload, CONTEXT))]);
    audit(ctx.db, ctx.actor, "backup.create", "backup", null, { files: evidence.length + 1, bytes: sealed.length });
    return sealed;
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function writeBackup(ctx: Context, out: string) {
  const data = createBackup(ctx);
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, data, { mode: 0o600 });
  return { file: resolve(out), bytes: data.length };
}

/** Opens an archive with this key and checks every path stays inside the data folder. */
function openArchive(vault: Vault, dataDir: string, archive: Uint8Array) {
  const raw = Buffer.from(archive);
  if (!raw.subarray(0, MAGIC.length).equals(MAGIC))
    throw new PdError("not_a_backup", "That file isn't a Broker Break backup.");
  let payload: Uint8Array;
  try {
    payload = vault.openBytes(raw.subarray(MAGIC.length), CONTEXT);
  } catch {
    throw new PdError(
      "vault_key_mismatch",
      "This backup was made with a different vault key. On a new computer, install with the old computer's recovery code first.",
    );
  }
  const root = resolve(dataDir) + sep;
  const entries = unpack(payload).map((e) => ({ ...e, target: resolve(dataDir, e.path) }));
  if (entries.some((e) => !e.target.startsWith(root))) {
    throw new PdError("not_a_backup", "The backup has a bad path in it.");
  }
  if (!entries.some((e) => e.target === resolve(dataDir, "broker-break.db"))) {
    throw new PdError("not_a_backup", "The backup has no database in it.");
  }
  return entries;
}

/**
 * Restores an archive into an empty data folder. Run with the key file the
 * backup was made with (restore it from the recovery code first if needed).
 */
export async function restoreBackup(paths: Paths, archive: string | Uint8Array) {
  const db = dbFile(paths);
  // The database and its -wal/-shm/-journal companions: any of them means the folder is in use.
  const dbName = basename(db);
  if (
    existsSync(paths.dataDir) &&
    readdirSync(paths.dataDir).some((f) => f.startsWith(dbName) && !f.endsWith(".restoring"))
  ) {
    throw new PdError("data_exists", "The data folder already has a database. Restore into an empty folder.");
  }
  await sodiumReady;
  const entries = openArchive(
    new Vault(readKey(paths)),
    paths.dataDir,
    typeof archive === "string" ? readFileSync(archive) : archive,
  );
  // The database is written under a temporary name and renamed into place last:
  // a restore that stops partway leaves no database, so it can simply be run again.
  for (const e of entries) {
    mkdirSync(dirname(e.target), { recursive: true });
    writeFileSync(e.target === db ? `${db}.restoring` : e.target, e.data, { mode: 0o600 });
  }
  renameSync(`${db}.restoring`, db);
  return { restored: entries.length, bytes: entries.reduce((n, e) => n + e.data.length, 0) };
}

/**
 * The dashboard's restore: replaces this install's data with a backup made
 * with the same key. What was here moves to a "before-restore-<time>" folder
 * in the data folder first, so nothing is deleted. The database is closed
 * here; the caller restarts the app, which then opens the restored one.
 */
export function replaceWithBackup(ctx: Context, archive: Uint8Array, now = new Date()) {
  requirePerson(ctx.actor, "restore a backup");
  const running = currentRun(ctx);
  if (running) throw new PdError("run_in_progress", "An agent run is going. Stop it on the Runs page, then restore.");
  const dataDir = ctx.paths.dataDir;
  const entries = openArchive(ctx.vault, dataDir, archive);
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  // Written beside the data first, so a full disk fails before anything moves.
  const staged = join(dataDir, `.restore-${stamp}`);
  const kept = join(dataDir, `before-restore-${stamp}`);
  try {
    for (const e of entries) {
      const target = join(staged, relative(dataDir, e.target));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, e.data, { mode: 0o600 });
    }
  } catch (err) {
    rmSync(staged, { recursive: true, force: true });
    throw err;
  }
  audit(ctx.db, ctx.actor, "backup.restore", "backup", null, { files: entries.length, kept: basename(kept) });
  ctx.db.$client.close();
  const db = dbFile(ctx.paths);
  const moved: string[] = [];
  const placed: string[] = [];
  try {
    mkdirSync(kept, { recursive: true });
    for (const f of readdirSync(dataDir)) {
      if (f.startsWith(basename(db)) || f === "evidence") {
        renameSync(join(dataDir, f), join(kept, f));
        moved.push(f);
      }
    }
    // The database goes last, so a restore that stops partway leaves none and the app won't open half of it.
    const stagedDb = join(staged, basename(db));
    for (const f of readdirSync(staged)) {
      if (f === basename(db)) continue;
      renameSync(join(staged, f), join(dataDir, f));
      placed.push(f);
    }
    renameSync(stagedDb, db);
  } catch (err) {
    // Put back what was here, so the app opens as it was after its restart.
    for (const f of placed) rmSync(join(dataDir, f), { recursive: true, force: true });
    for (const f of moved) renameSync(join(kept, f), join(dataDir, f));
    rmSync(staged, { recursive: true, force: true });
    throw err;
  }
  rmSync(staged, { recursive: true, force: true });
  return { restored: entries.length, kept: basename(kept) };
}
