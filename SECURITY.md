# Security

Broker Break stores sensitive personal details about the people it protects. Please report vulnerabilities privately through GitHub's "Report a vulnerability" button on the Security tab, not in a public issue.

## How data is protected

- Personal data lives in a Docker volume (or a folder you choose), never in this repository.
- A random 32-byte vault key, kept outside the data volume and passed to the container as a Docker secret, encrypts each personal value with XChaCha20-Poly1305 (libsodium). Each value is bound to its column, so it can't be moved elsewhere and still decrypt.
- The key is shown once as a recovery code. Without the key file or the code, the data can't be recovered.
- Every reveal of identifier values is written to an audit log, which never holds the values themselves.

## What it does not protect against

Someone already signed in to your computer account can read the key file and the data. Treat this app like a password manager: keep your computer locked.

Whole-database encryption (SQLite3 Multiple Ciphers) is planned; see the issue tracker.
