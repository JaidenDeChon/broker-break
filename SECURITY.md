# Security

Broker Break stores sensitive personal details about the people it protects. Please report vulnerabilities privately through GitHub's "Report a vulnerability" button on the Security tab, not in a public issue.

## How data is protected

- Personal data lives in a Docker volume (or a folder you choose), never in this repository.
- A random 32-byte vault key, kept outside the data volume and passed to the container as a Docker secret, protects everything.
- The whole database file, including its write-ahead log, is encrypted with ChaCha20-Poly1305 by SQLite3 Multiple Ciphers, using a key derived from the vault key.
- Inside it, each personal value is encrypted again with XChaCha20-Poly1305 (libsodium) under a separate key and bound to its column, so it can't be moved elsewhere and still decrypt.
- The key is shown once as a recovery code. Without the key file or the code, the data can't be recovered.
- Every reveal of identifier values is written to an audit log, which never holds the values themselves.
- The opt-out inbox's IMAP password and the confirmation links found there are sealed; emails themselves are never stored. IMAP always uses TLS (or required STARTTLS). Only emails with a passing DKIM signature from the broker's domain are used, and only https links on that domain without an embedded redirect reach an agent.
- Discord messages carry a person's display name, the site and what's needed, never identifier values. Only replies from the Discord user ids you list can answer a task.
- Screenshots, confirmation pages and the optional redacted ID are sealed with XChaCha20-Poly1305 before they're written to the data folder.
- Adding a redacted ID from a phone opens a second listener on the local network only while a one-time link is open: one upload, one person, ten minutes, a 256-bit code kept in the URL fragment, closed after ten wrong codes. It serves only the phone page and its upload call. Redaction happens in the browser: on the phone, or on the computer after the phone sends the photo as taken, which is then held only in memory (never on disk), readable only with a dashboard session, and wiped on save, close or the link's expiry.
- Agents get one job's fields at a time. A redacted ID is decrypted only for an opt-out the person approved (or after they turned on auto-send), into that job's own folder, and deleted when the job is reported. The built-in agent's browser opens web pages only and can upload files only from its output folder, and the screenshots an agent reports are taken only from there.
- The agent's browser reaches sites on the internet only, never this computer or the home network, whichever browser it is (Chromium, Camoufox, or Chrome on your computer). Its one way out is a gate inside the app that looks each name up, checks every address it has and connects to exactly those, for links, redirects and everything a page loads alike (`packages/browser/src/home-network.ts`). What it can't tell: a device at home that has an internet address of its own, such as over IPv6, or your router at your public address.

## What it does not protect against

Someone already signed in to your computer account can read the key file and the data. Treat this app like a password manager: keep your computer locked.
