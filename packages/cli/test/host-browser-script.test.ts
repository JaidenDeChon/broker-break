import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * scripts/host-browser.sh itself, with stand-ins for docker and Chrome. The
 * stand-in Chrome leaves what a real one does in its profile, and needs a
 * moment to save its cookies when it's asked to close.
 */
const SCRIPT = join(import.meta.dir, "..", "..", "..", "scripts", "host-browser.sh");
const PLAN = "port 23456\nminutes 5\n";
/** How long the stand-in takes to close: longer than it takes to ask twice. */
const CLOSING_SECONDS = 2;
const WAIT_MS = 10_000;
const POLL_MS = 50;
const TEST_MS = 30_000;

let dir: string;
let profile: string;

const standIn = (name: string, body: string) => {
  const file = join(dir, "bin", name);
  writeFileSync(file, `#!/bin/sh\n${body}`);
  chmodSync(file, 0o755);
};
const asked = () => (existsSync(join(dir, "asked")) ? readFileSync(join(dir, "asked"), "utf8").trim().split("\n") : []);
const until = async (what: () => boolean) => {
  for (const end = Date.now() + WAIT_MS; Date.now() < end; await Bun.sleep(POLL_MS)) if (what()) return;
  throw new Error("Waited too long.");
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pd-host-browser-"));
  profile = join(dir, "data", "broker-break", "host-browser");
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "plan"), PLAN);
  // The same paths on a Mac, whose own Chrome this mustn't open.
  standIn("uname", "echo Linux\n");
  standIn("docker", "echo 127.0.0.1:14321\n");
  standIn(
    "google-chrome",
    `profile="$(printf '%s\\n' "$@" | sed -n 's/^--user-data-dir=//p')"
close() {
  echo asked >> "${dir}/asked"
  sleep ${CLOSING_SECONDS}
  echo saved > "$profile/Default/Cookies"
  exit 0
}
trap close TERM
ln -s another-computer-1 "$profile/SingletonLock"
echo page > "$profile/Default/History"
echo open > "${dir}/open"
while :; do sleep 0.1; done
`,
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (...args: string[]) =>
  Bun.spawn(["sh", SCRIPT, ...args], {
    env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, XDG_DATA_HOME: join(dir, "data") },
    stdout: "pipe",
  });
/** The stand-in's processes on this profile. */
const isOpen = () =>
  Bun.spawnSync(["pgrep", "-f", `user-data-dir=${profile}`])
    .stdout.toString()
    .trim() !== "";
/** A stuck one gets CLOSE_SECONDS (in the script) to close before it's stopped. */
const STUCK_MS = 25_000;

test.skipIf(process.platform === "win32")(
  "a Chrome that won't close, left by a script that was killed, is stopped",
  async () => {
    standIn("google-chrome", `trap '' TERM\necho open > "${dir}/open"\nwhile :; do sleep 0.1; done\n`);
    const script = run(join(dir, "plan"));
    await until(() => existsSync(join(dir, "open")));
    script.kill("SIGKILL");
    await script.exited;
    expect(isOpen()).toBe(true);
    expect(await run("--close").exited).toBe(0);
    expect(isOpen()).toBe(false);
    // Nothing to close is fine.
    expect(await run("--close").exited).toBe(0);
  },
  STUCK_MS,
);

test.skipIf(process.platform === "win32")(
  "asked to close more than once, Chrome is told once, saves its cookies and leaves nothing else",
  async () => {
    const script = run(join(dir, "plan"));
    await until(() => existsSync(join(dir, "open")));
    // The helper asks again each time it reports, until the script ends.
    script.kill("SIGTERM");
    await until(() => asked().length > 0);
    script.kill("SIGTERM");
    expect(await script.exited).toBe(0);
    expect(asked()).toEqual(["asked"]);
    expect(await new Response(script.stdout).text()).toBe("Opened Chrome for a run.\nChrome closed.\n");
    // Its lock is a link to nothing, and goes too.
    expect(readdirSync(profile)).toEqual(["Default"]);
    expect(readdirSync(join(profile, "Default")).sort()).toEqual(["Cookies", "Preferences"]);
    expect(readFileSync(join(profile, "Default", "Cookies"), "utf8")).toBe("saved\n");
  },
  TEST_MS,
);
