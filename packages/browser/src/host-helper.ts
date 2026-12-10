import { HOST_CHROME_PORT } from "./host";

/**
 * The helper a person downloads from Settings and double-clicks once, so
 * agents can browse in Chrome on their own computer (host.ts). The app runs
 * in Docker and can't open programs on the computer itself, so this is the
 * one step it hands over. The helper opens Chrome with its own profile and
 * the control port, and from then on opens it at every login. Opening the
 * helper again on a Mac offers to stop that.
 */

export type BrowserHelperOs = "mac" | "windows";
export const BROWSER_HELPER_OS: readonly BrowserHelperOs[] = ["mac", "windows"];

const LABEL = "org.brokerbreak.chrome";
const APP = "Broker Break Chrome";

/** Chrome's switches: its own profile, the control port, no welcome pages. */
const chromeArgs = (profile: string, port: number) => [
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${port}`,
  "--no-first-run",
  "--no-default-browser-check",
];

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function macLauncher(port: number) {
  const args = chromeArgs("$PROFILE", port)
    .map((a) => `"${a}"`)
    .join(" ");
  const plistArgs = ["/usr/bin/open", "-na", "Google Chrome", "--args", ...chromeArgs("__PROFILE__", port)]
    .map((a) => `    <string>${xml(a)}</string>`)
    .join("\n");
  return `#!/bin/sh
# ${APP}: opens Chrome for Broker Break's agents, and at every login.
PROFILE="$HOME/Library/Application Support/Broker Break/Chrome"
AGENT="$HOME/Library/LaunchAgents/${LABEL}.plist"
say() { /usr/bin/osascript -e "display dialog \\"$1\\" with title \\"${APP}\\" buttons {$2} default button 1" -e 'button returned of result' 2>/dev/null; }

if ! /usr/bin/open -Ra "Google Chrome" 2>/dev/null; then
  if [ "$(say "Broker Break needs Google Chrome. Download it, install it, then open ${APP} again." '"Download Chrome", "Cancel"')" = "Download Chrome" ]; then
    /usr/bin/open "https://www.google.com/chrome/"
  fi
  exit 0
fi

if [ -f "$AGENT" ]; then
  answer="$(say "Broker Break's Chrome opens when you log in. It's open now if you see its window." '"OK", "Stop opening it at login"')"
  if [ "$answer" = "Stop opening it at login" ]; then
    /bin/launchctl unload "$AGENT" 2>/dev/null
    /bin/rm -f "$AGENT"
    say "Done. Broker Break's agents use their own browser again once you quit this Chrome." '"OK"' >/dev/null
    exit 0
  fi
else
  /bin/mkdir -p "$HOME/Library/LaunchAgents"
  /bin/cat > "$AGENT" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${plistArgs}
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
PLIST
  /usr/bin/sed -i '' "s|__PROFILE__|$PROFILE|" "$AGENT"
  /bin/mkdir -p "$PROFILE"
  /bin/chmod 700 "$PROFILE"
  # Loading it opens Chrome now, as it will at every login.
  /bin/launchctl load "$AGENT" 2>/dev/null && exit 0
fi

/bin/mkdir -p "$PROFILE"
/bin/chmod 700 "$PROFILE"
exec /usr/bin/open -na "Google Chrome" --args ${args}
`;
}

const MAC_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>launcher</string>
  <key>CFBundleIdentifier</key>
  <string>${LABEL}.helper</string>
  <key>CFBundleName</key>
  <string>${APP}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
`;

function windowsLauncher(port: number) {
  const args = chromeArgs("%LOCALAPPDATA%\\Broker Break\\Chrome", port)
    .map((a) => (a.includes("%") ? `"${a}"` : a))
    .join(" ");
  return [
    "@echo off",
    `rem ${APP}: opens Chrome for Broker Break's agents, and at every login.`,
    "rem To stop that, turn it off under Settings > Apps > Startup.",
    'set "CHROME="',
    'for %%p in ("%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe" "%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe" "%LOCALAPPDATA%\\Google\\Chrome\\Application\\chrome.exe") do if exist %%p set "CHROME=%%~p"',
    "if not defined CHROME (",
    '  start "" "https://www.google.com/chrome/"',
    "  exit /b 1",
    ")",
    'set "STARTUP=%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\Broker Break Chrome.bat"',
    'if /i not "%~f0"=="%STARTUP%" copy /y "%~f0" "%STARTUP%" >nul',
    'if not exist "%LOCALAPPDATA%\\Broker Break\\Chrome" mkdir "%LOCALAPPDATA%\\Broker Break\\Chrome"',
    `start "" "%CHROME%" ${args}`,
    "",
  ].join("\r\n");
}

/** The download for one OS: its file name, type and bytes. */
export function hostHelper(os: BrowserHelperOs, port = HOST_CHROME_PORT) {
  if (os === "windows") {
    return {
      name: "Broker Break Chrome.bat",
      type: "application/octet-stream",
      bytes: Buffer.from(windowsLauncher(port)),
    };
  }
  const bytes = zip([
    { path: `${APP}.app/Contents/Info.plist`, data: MAC_PLIST },
    { path: `${APP}.app/Contents/MacOS/launcher`, data: macLauncher(port), executable: true },
  ]);
  return { name: `${APP}.zip`, type: "application/zip", bytes };
}

/* A zip with Unix permissions, so the Mac keeps the launcher runnable ------ */

function zip(files: { path: string; data: string; executable?: boolean }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.path);
    const data = Buffer.from(f.data);
    const crc = Bun.hash.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(0, 10); // time, date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE((3 << 8) | 20, 4); // made by Unix
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(0, 10);
    entry.writeUInt32LE(0, 12);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(0, 30); // extra, comment lengths
    entry.writeUInt32LE(0, 34); // disk, internal attributes
    entry.writeUInt32LE(((f.executable ? 0o100755 : 0o100644) << 16) >>> 0, 38);
    entry.writeUInt32LE(offset, 42);
    parts.push(local, name, data);
    central.push(entry, name);
    offset += local.length + name.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}
