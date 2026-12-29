import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";

/** Tiny IMAP and SMTP servers on this computer, so tests run the real mail clients with nothing leaving it. */

export interface Pem {
  key: string;
  cert: string;
}

/** A self-signed certificate for a name, or null without openssl. */
export function selfSigned(altName: string): Pem | null {
  if (!Bun.which("openssl")) return null;
  const dir = mkdtempSync(join(tmpdir(), "pd-cert-"));
  const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  try {
    const made = Bun.spawnSync(
      `openssl req -x509 -newkey rsa:2048 -nodes -keyout ${key} -out ${cert} -days 30 -subj /CN=test -addext subjectAltName=${altName}`.split(
        " ",
      ),
      { stderr: "ignore" },
    );
    return made.success ? { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") } : null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function listen(onLine: (line: string, say: (s: string) => void) => void, greeting: string, pem?: Pem) {
  const lines: string[] = [];
  const open = new Set<Socket>();
  const handle = (s: Socket) => {
    open.add(s);
    s.on("error", () => {});
    s.write(`${greeting}\r\n`);
    let buffer = "";
    s.on("data", (d) => {
      buffer += d.toString("utf8");
      for (let i = buffer.indexOf("\r\n"); i >= 0; i = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        lines.push(line);
        onLine(line, (out) => s.write(`${out}\r\n`));
      }
    });
  };
  const server: Server = pem ? tls.createServer(pem, handle) : createServer(handle);
  server.on("tlsClientError", () => {});
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    port: (server.address() as { port: number }).port,
    lines,
    close: () => {
      for (const s of open) s.destroy();
      server.close();
    },
  };
}

export interface FakeFolder {
  /** Flags in the LIST answer, like "\\Junk". */
  flags?: string;
  mail?: string[];
}

/** An inbox with folders. `login` is the answer to a sign-in attempt: "OK", or what a server says no with. */
export function imapServer(folders: Record<string, FakeFolder>, opts: { login?: string; pem?: Pem } = {}) {
  let selected = "INBOX";
  return listen(
    (line, say) => {
      const [tag, ...rest] = line.split(" ");
      const command = rest.join(" ");
      const ok = () => say(`${tag} OK done`);
      if (/^CAPABILITY/i.test(command)) say("* CAPABILITY IMAP4rev1 SASL-IR AUTH=PLAIN AUTH=XOAUTH2");
      if (/^(LOGIN|AUTHENTICATE)/i.test(command)) return say(`${tag} ${opts.login ?? "OK signed in"}`);
      if (/^LIST "" ""/i.test(command)) say('* LIST (\\Noselect) "/" ""');
      else if (/^LIST/i.test(command)) {
        for (const [name, f] of Object.entries(folders)) say(`* LIST (${f.flags ?? ""}) "/" "${name}"`);
      }
      const select = /^(?:SELECT|EXAMINE) "?([^"]+)"?/i.exec(command);
      if (select) {
        selected = select[1]!;
        if (!folders[selected]) return say(`${tag} NO no such folder`);
        say(`* ${folders[selected]!.mail?.length ?? 0} EXISTS`);
        say("* OK [UIDVALIDITY 1] ok");
      }
      const mail = folders[selected]?.mail ?? [];
      if (/^UID SEARCH/i.test(command)) say(`* SEARCH ${mail.map((_, i) => i + 1).join(" ")}`);
      if (/^UID FETCH/i.test(command)) {
        mail.forEach((m, i) => {
          const at = '"07-Dec-2026 12:00:00 +0000"';
          say(`* ${i + 1} FETCH (UID ${i + 1} INTERNALDATE ${at} BODY[] {${Buffer.byteLength(m)}}\r\n${m})`);
        });
      }
      ok();
    },
    "* OK ready",
    opts.pem,
  );
}

/** Takes one letter. `answers` replaces the reply to a command that starts with its key. */
export function smtpServer(answers: Record<string, string> = {}, pem?: Pem) {
  let data = false;
  return listen(
    (line, say) => {
      if (data) {
        if (line === ".") {
          data = false;
          say(answers["."] ?? "250 taken");
        }
        return;
      }
      const answer = Object.entries(answers).find(([k]) => line.toUpperCase().startsWith(k))?.[1];
      if (answer) return say(answer);
      if (/^EHLO/i.test(line)) return say("250-fake\r\n250 AUTH PLAIN LOGIN XOAUTH2");
      if (/^AUTH/i.test(line)) return say("235 in");
      if (/^DATA/i.test(line)) {
        data = true;
        return say("354 go on");
      }
      say(/^QUIT/i.test(line) ? "221 bye" : "250 ok");
    },
    "220 fake",
    pem,
  );
}
