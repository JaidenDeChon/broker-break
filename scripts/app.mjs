// Runs the installer for this computer: install.ps1 on Windows, install.sh elsewhere.
// Plain JavaScript, so it runs under Node (npm run) as well as Bun (bun run).
//
//   node scripts/app.mjs install [installer options]   build and (re)start the app
//   node scripts/app.mjs update [installer options]    fetch the newest version, then the same
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const [command, ...options] = process.argv.slice(2);
const windowsNames = {
  "--yes": "-Yes",
  "--data": "-Data",
  "--dir": "-Dir",
  "--recover": "-Recover",
  "--no-open": "-NoOpen",
  "--update": "-Update",
};

function run(cmd, args) {
  const result = spawnSync(cmd, args, { cwd: root, stdio: "inherit" });
  if (result.error) {
    console.error(`Couldn't run ${cmd}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (command !== "install" && command !== "update") {
  console.error("Usage: node scripts/app.mjs install|update [installer options]");
  process.exit(1);
}
// The installer fetches the newest version itself: git pull --ff-only in a clone, else GitHub's download.
if (command === "update") options.unshift("--update");
if (process.platform === "win32") {
  // install.sh's option names work here too: --no-open becomes -NoOpen, and so on.
  const psOptions = options.map((o) => windowsNames[o] ?? o);
  run("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "install.ps1"), ...psOptions]);
} else {
  run("sh", [join(root, "install.sh"), ...options]);
}
