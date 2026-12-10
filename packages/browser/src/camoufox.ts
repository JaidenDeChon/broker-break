import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { arch, platform } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { CAMOUFOX_IDENTITY, camoufoxDir, FIREFOX_PROFILE_PREFS } from "@broker-break/core/browser-profile";
import { PdError } from "@broker-break/core/errors";
import AdmZip from "adm-zip";
import { loadPin } from "camoufox-js/dist/browser-pin.js";

/**
 * Camoufox: a Firefox made to pass bot checks (camoufox.com), the agent's
 * other browser. It's too big to come with Broker Break (about 650 MB to
 * download), so a person downloads it from Settings. It installs into the
 * data folder in camoufox-js's own layout, the exact build camoufox-js is
 * tested with, so camoufox-js finds it to make each launch's fingerprint.
 *
 * It runs on its own Playwright (playwright-core-camoufox): Camoufox's
 * automation protocol is pinned to an older Playwright than Patchright's.
 */

const SYSTEMS: Partial<Record<NodeJS.Platform, { os: string; exe: string }>> = {
  linux: { os: "lin", exe: "camoufox-bin" },
  darwin: { os: "mac", exe: "Camoufox.app/Contents/MacOS/camoufox" },
  win32: { os: "win", exe: "camoufox.exe" },
};
const ARCHES: Partial<Record<string, string>> = { x64: "x86_64", arm64: "arm64" };

/**
 * The virtual screen Camoufox runs on: big enough for any screen its
 * fingerprints say they have (FINGERPRINT_SCREEN), so its window always fits.
 */
export const CAMOUFOX_SCREEN = { width: 1920, height: 1080 };
const FINGERPRINT_SCREEN = { minWidth: 1280, maxWidth: 1920, minHeight: 720, maxHeight: 1080 };

/**
 * The pinned build's checksums, worked out from the downloads when it was
 * pinned, so a download is checked against what was tested, not only against
 * what the same server says. A new pin without its sums here falls back to
 * GitHub's own record of them.
 */
const SHA256: Record<string, string> = {
  "camoufox-152.0.4-beta.30-lin.x86_64.zip": "5720d45b894ce1770543de024c6f10d514b38be560fa2dc3226b3d8586caf672",
  "camoufox-152.0.4-beta.30-lin.arm64.zip": "60447260af8bebdb0ec3f2aa72f687b879e5598367303de2e3fdbc7a5be8c124",
  "camoufox-152.0.4-beta.30-mac.arm64.zip": "3b43e766574f286a6a63296cf58b660b7a3120952086c869b4df4c9a71604bc3",
  "camoufox-152.0.4-beta.30-mac.x86_64.zip": "f12f90a3650478e670064a2f071c13b998fdd1125f79dc9f6cad5a9b9395b4bc",
  "camoufox-152.0.4-beta.30-win.x86_64.zip": "ea52a02fb1cfb1813ef6a326bea03fb2b650c9774143d953a94a27bfc8f10072",
};

/** How long the download may go without a byte before it's given up. */
const STALL_MS = 60_000;

/** The build to install and its download, for this computer; null where Camoufox has none. */
export function camoufoxRelease() {
  const pin = loadPin();
  const system = SYSTEMS[platform()];
  const cpu = ARCHES[arch()];
  if (!pin || !system || !cpu) return null;
  const file = `camoufox-${pin.version}-${pin.build}-${system.os}.${cpu}.zip`;
  return {
    pin,
    file,
    url: `https://github.com/${pin.repo}/releases/download/${pin.tag}/${file}`,
    /** Where camoufox-js looks for it: browsers/<repo>/<version>-<build>. */
    folder: join("browsers", pin.repoName, `${pin.version}-${pin.build}`),
    exe: system.exe,
  };
}

/** Where this build is, or would be, in the data folder. */
function installPath(dataDir: string) {
  const r = camoufoxRelease();
  return r ? { release: r, dir: join(camoufoxDir(dataDir), r.folder) } : null;
}

/** The installed build's program, or null when it isn't downloaded. */
export function camoufoxExecutable(dataDir: string): string | null {
  const p = installPath(dataDir);
  if (!p || !existsSync(join(p.dir, "version.json"))) return null;
  const exe = join(p.dir, p.release.exe);
  return existsSync(exe) ? exe : null;
}

export type CamoufoxProgress = { phase: "downloading" | "checking" | "unpacking"; done: number; total: number };

/** The download's checksum, from GitHub's release record; null when GitHub doesn't answer. For a new pin. */
async function publishedSha256(r: NonNullable<ReturnType<typeof camoufoxRelease>>): Promise<string | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${r.pin.repo}/releases/tags/${r.pin.tag}`, {
      headers: { accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const { assets } = (await res.json()) as { assets?: { name: string; digest?: string }[] };
    const digest = assets?.find((a) => a.name === r.file)?.digest;
    return digest?.startsWith("sha256:") ? digest.slice(7).toLowerCase() : null;
  } catch {
    return null;
  }
}

async function sha256(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

const COULDNT = "Couldn't download Camoufox. Check that this computer is online, then try again.";

/**
 * Downloads and unpacks Camoufox into the data folder, telling `progress` how
 * it's going, and removes any other version. Checked against its checksum.
 * One at a time (the caller sees to it). Safe to call again: a finished
 * install is kept.
 */
export async function installCamoufox(dataDir: string, progress: (p: CamoufoxProgress) => void = () => {}) {
  const p = installPath(dataDir);
  if (!p) throw new PdError("camoufox_unsupported", "Camoufox has no version for this computer.");
  if (camoufoxExecutable(dataDir)) return;
  const root = camoufoxDir(dataDir);
  const browsers = join(root, "browsers");
  mkdirSync(browsers, { recursive: true, mode: 0o755 });
  // Left by a download that was cut off.
  for (const name of readdirSync(browsers)) {
    if (name.startsWith(".staging-")) rmSync(join(browsers, name), { recursive: true, force: true });
  }
  const work = mkdtempSync(join(browsers, ".staging-"));
  try {
    const zip = join(work, p.release.file);
    const expected = SHA256[p.release.file] ?? (await publishedSha256(p.release));
    if (!expected) throw new PdError("camoufox_download", COULDNT);
    // Given up when no byte arrives for a while, so a stalled download doesn't hang forever.
    const stalled = new AbortController();
    let timer = setTimeout(() => stalled.abort(), STALL_MS);
    const res = await fetch(p.release.url, { signal: stalled.signal }).catch(() => null);
    if (!res?.ok || !res.body) {
      clearTimeout(timer);
      throw new PdError("camoufox_download", COULDNT);
    }
    const total = Number(res.headers.get("content-length")) || 0;
    let done = 0;
    let told = 0;
    const out = createWriteStream(zip, { mode: 0o600 });
    await res.body
      .pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, c) {
            clearTimeout(timer);
            timer = setTimeout(() => stalled.abort(), STALL_MS);
            done += chunk.byteLength;
            if (done - told > 4_000_000) {
              told = done;
              progress({ phase: "downloading", done, total });
            }
            c.enqueue(chunk);
          },
        }),
      )
      .pipeTo(Writable.toWeb(out))
      .catch(() => {
        throw new PdError("camoufox_download", COULDNT);
      })
      .finally(() => clearTimeout(timer));
    progress({ phase: "checking", done, total });
    if ((await sha256(zip)) !== expected) {
      throw new PdError("camoufox_download", "The download didn't match its checksum. Try again.");
    }
    const unpacked = join(work, "camoufox");
    const archive = new AdmZip(zip);
    const entries = archive.getEntries();
    for (const [n, entry] of entries.entries()) {
      // A folder's entry would unpack everything under it again.
      if (!entry.isDirectory) archive.extractEntryTo(entry, unpacked, true, true);
      if (n % 200 === 0) {
        progress({ phase: "unpacking", done: n, total: entries.length });
        // Lets the dashboard answer between batches.
        await new Promise((r) => setImmediate(r));
      }
    }
    rmSync(zip, { force: true });
    // The zip doesn't keep which files are programs.
    if (platform() !== "win32") execFileSync("chmod", ["-R", "755", unpacked]);
    // camoufox-js's record of the build (pkgman.ts, Version.fromPath).
    writeFileSync(
      join(unpacked, "version.json"),
      JSON.stringify({
        version: p.release.pin.version,
        build: p.release.pin.build,
        prerelease: false,
        sha256: expected,
      }),
    );
    rmSync(p.dir, { recursive: true, force: true });
    mkdirSync(join(p.dir, ".."), { recursive: true });
    renameSync(unpacked, p.dir);
    // Older versions, left from before an update.
    for (const repo of readdirSync(browsers, { withFileTypes: true })) {
      if (!repo.isDirectory() || repo.name.startsWith(".")) continue;
      for (const v of readdirSync(join(browsers, repo.name))) {
        const dir = join(browsers, repo.name, v);
        if (dir !== p.dir) rmSync(dir, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Removes the download, every version of it. */
export function removeCamoufox(dataDir: string) {
  rmSync(camoufoxDir(dataDir), { recursive: true, force: true });
}

/**
 * How Camoufox starts for the agent: the fingerprint (which computer it says
 * it is) is made once per profile and kept with it, so a site that let the
 * browser in once sees the same computer again, not a new one with the old
 * cookies. A new download, or clearing the cookies, makes a new one.
 */
export async function camoufoxLaunch(opts: {
  dataDir: string;
  /** The profile folder, whose identity file it reads and writes. */
  profile: string;
  headless: boolean;
  cacheDir: string;
  /** The environment the browser gets, besides Camoufox's own settings. */
  env: Record<string, string>;
}) {
  const executablePath = camoufoxExecutable(opts.dataDir);
  const release = camoufoxRelease();
  if (!executablePath || !release) {
    throw new PdError("camoufox_missing", "Camoufox isn't downloaded. Download it in Settings.");
  }
  const build = `${release.pin.version}-${release.pin.build}`;
  const file = join(opts.profile, CAMOUFOX_IDENTITY);
  type Identity = { build: string; env: Record<string, string>; prefs: Record<string, unknown> };
  let identity: Identity | null = null;
  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as Identity;
    if (saved.build === build) identity = saved;
  } catch {}
  if (!identity) {
    identity = await makeIdentity(opts.dataDir, executablePath, build);
    mkdirSync(opts.profile, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(identity), { mode: 0o600 });
  }
  return {
    executablePath,
    headless: opts.headless,
    env: { ...opts.env, ...identity.env },
    firefoxUserPrefs: {
      ...identity.prefs,
      ...FIREFOX_PROFILE_PREFS,
      "browser.cache.disk.parent_directory": opts.cacheDir,
    },
  };
}

/**
 * Asks camoufox-js for a new fingerprint: Windows or macOS (as most visitors
 * are), on a screen that fits the virtual one. Without
 * Camoufox's ad blocker, which it would download on every new install.
 */
async function makeIdentity(dataDir: string, executablePath: string, build: string) {
  // camoufox-js reads where it's installed once, when it loads.
  const dir = camoufoxDir(dataDir);
  if (process.env.CAMOUFOX_INSTALL_DIR && process.env.CAMOUFOX_INSTALL_DIR !== dir) {
    throw new Error("Camoufox is already in use from another folder.");
  }
  process.env.CAMOUFOX_INSTALL_DIR = dir;
  const { launchOptions } = await import("camoufox-js/dist/utils.js");
  // It may print notes; stdout can be the MCP server's channel, so they go to stderr.
  const log = console.log;
  console.log = console.error;
  try {
    const o = (await launchOptions({
      executable_path: executablePath,
      os: Math.random() < 0.7 ? "windows" : "macos",
      screen: FINGERPRINT_SCREEN,
      exclude_addons: ["UBO"],
      headless: false,
      env: {},
    })) as { env?: Record<string, string>; firefoxUserPrefs?: Record<string, unknown> };
    const env = Object.fromEntries(
      Object.entries(o.env ?? {}).filter(([k]) => k.startsWith("CAMOU_CONFIG_") || k === "FONTCONFIG_PATH"),
    );
    return { build, env, prefs: o.firefoxUserPrefs ?? {} };
  } finally {
    console.log = log;
  }
}
