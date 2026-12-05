# Spikes

Short checks of risky assumptions in the architecture plan, and what we decided.

## #5: Whole-database encryption with SQLite3 Multiple Ciphers (Dec 2026)

**Question.** Can Bun's built-in SQLite (`bun:sqlite`) load SQLite3 Multiple Ciphers so the whole database file is encrypted?

**Finding.** Not on Linux. `Database.setCustomSQLite()` returns without error, but Bun links SQLite statically on Linux and keeps using its own copy (`sqlite3mc_version()` doesn't exist afterward). Since the app runs in a Linux container on every OS, this rules out `bun:sqlite`.

**What works.** [`better-sqlite3-multiple-ciphers`](https://www.npmjs.com/package/better-sqlite3-multiple-ciphers) (13.2.0, SQLite3 Multiple Ciphers 2.7.1, SQLite 3.54.1) loads under Bun through Node-API. It ships prebuilt binaries for linux-x64, linux-arm64, macOS and Windows, so the image needs no compiler. Drizzle's `better-sqlite3` driver works with it through a package alias (`"better-sqlite3": "npm:better-sqlite3-multiple-ciphers"`).

Checked:

- The database file and its WAL contain no plaintext, not even the SQLite header.
- Plain SQLite reports "file is not a database"; a wrong key fails the same way, and `pd` turns that into a clear `vault_key_mismatch` error.
- Opening costs well under a millisecond with a raw 32-byte key.
- It runs in the Docker image as the unprivileged user.

**Decision.** Use it. The cipher is ChaCha20-Poly1305 (the library's default). The file key is derived from the vault key with libsodium's KDF (`crypto_kdf_derive_from_key`, context `bbdbfile`), so it never equals the field-encryption key. Field-level encryption of personal values stays as a second layer. A database created before this change is encrypted in place the first time it's opened.

## #6: Playwright with Chromium under Bun (Dec 2026)

**Question.** Can agents drive Chromium through Playwright from Bun inside our image, or do we need Node for the browser part?

**Finding.** Bun works. Playwright 1.65.2 under Bun 1.4 launched headless Chromium 158, filled and submitted a form, and took a screenshot, both on a Linux host and in a container (as root and as uid 1000), in about 0.3 to 1 second.

**Decision.** No Node fallback needed. `packages/browser` wraps the launch, and `bun run browser:smoke` repeats the check. The Dockerfile has an `app-browser` target that adds Chromium's headless shell and its system libraries through `playwright install --with-deps --only-shell chromium`; CI builds it and runs the smoke test as the unprivileged user. It isn't the default target yet because nothing uses the browser until phase 2. Playwright's own image (`mcr.microsoft.com/playwright`) also works with Bun copied in, but it is about 3.6 GB, against about 0.3 GB for ours before Chromium.
