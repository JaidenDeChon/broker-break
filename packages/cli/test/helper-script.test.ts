import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * scripts/helper.sh with an app that hands out one Chrome job and then goes
 * away for good, as when Docker stops partway through a run. Stand-ins for
 * curl (the app), docker and Chrome.
 */
const SCRIPTS = join(import.meta.dir, "..", "..", "..", "scripts");
const SILENT_SECONDS = 2;
const POLL_MS = 100;
const WAIT_MS = 20_000;
const TEST_MS = 60_000;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pd-helper-"));
  for (const d of ["bin", "scripts", "secrets"]) mkdirSync(join(dir, d));
  cpSync(join(SCRIPTS, "host-browser.sh"), join(dir, "scripts", "host-browser.sh"));
  const helper = readFileSync(join(SCRIPTS, "helper.sh"), "utf8");
  const quick = helper.replace(/^APP_SILENT_SECONDS=\d+$/m, `APP_SILENT_SECONDS=${SILENT_SECONDS}`);
  expect(quick).not.toBe(helper);
  writeFileSync(join(dir, "scripts", "helper.sh"), quick);
  writeFileSync(join(dir, "secrets", "helper_token"), "token");
  standIn("uname", "echo Linux");
  standIn("docker", "echo 127.0.0.1:14321");
  standIn("google-chrome", `echo $$ > "${dir}/chrome"\nexec sleep 300`);
  // The app: one job, its plan, and then nothing.
  standIn(
    "curl",
    `case "$*" in
  */helper/check-in*) [ -e "${dir}/asked" ] && exit 7; touch "${dir}/asked"; echo '{"job":{"id":"abc-1","action":"browser"}}' ;;
  */plan*) printf 'port 23456\\nminutes 60\\n' ;;
  *) exit 7 ;;
esac`,
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const standIn = (name: string, body: string) => {
  const file = join(dir, "bin", name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
};
const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
  } catch {
    return false;
  }
};
const until = async (what: () => boolean) => {
  for (const end = Date.now() + WAIT_MS; Date.now() < end; await Bun.sleep(POLL_MS)) if (what()) return;
  throw new Error("Waited too long.");
};

test.skipIf(process.platform !== "linux")(
  "the helper closes Chrome by itself once the app has stopped answering",
  async () => {
    const helper = Bun.spawn(["sh", join(dir, "scripts", "helper.sh"), "run"], {
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, XDG_DATA_HOME: join(dir, "data") },
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      await until(() => existsSync(join(dir, "chrome")));
      const chrome = Number(readFileSync(join(dir, "chrome"), "utf8"));
      expect(running(chrome)).toBe(true);
      await until(() => !running(chrome));
    } finally {
      helper.kill("SIGKILL");
    }
  },
  TEST_MS,
);
