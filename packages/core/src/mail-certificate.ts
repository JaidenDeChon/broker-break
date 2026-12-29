import { X509Certificate } from "node:crypto";
import tls from "node:tls";
import { PdError } from "./errors";
import type { Mailbox } from "./people";

/**
 * Certificates for mail servers no public authority vouches for, such as
 * Proton Mail Bridge on this computer (127.0.0.1, or host.docker.internal from
 * the container) or a server at home. The person saves the server's own
 * certificate, or their authority's, with the mailbox. The connection is still
 * verified: against that certificate as well as the public ones.
 */

/** Real certificate files are a few kilobytes, a chain a little more. */
export const MAX_CERTIFICATE_CHARS = 65_536;

const BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

const bad = (message: string) => new PdError("invalid_certificate", message, { field: "certificate" });

/** The certificates in a PEM file, cleaned of anything around them, or an error that says what's wrong with it. */
export function checkCertificate(pem: string, now = new Date()): string {
  if (pem.length > MAX_CERTIFICATE_CHARS) throw bad("That file is too big to be a certificate.");
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(pem)) {
    throw bad("That file holds a private key. Keep it to yourself and choose the file with only the certificate.");
  }
  const blocks = pem.match(BLOCK);
  if (!blocks) {
    throw bad('That isn\'t a PEM certificate. The file should start with "-----BEGIN CERTIFICATE-----".');
  }
  for (const block of blocks) {
    let cert: X509Certificate;
    try {
      cert = new X509Certificate(block);
    } catch {
      throw bad("That certificate is damaged or cut off. Export it again and choose the new file.");
    }
    if (Date.parse(cert.validTo) < now.getTime()) {
      throw bad("That certificate has expired. Export a new one from the mail server.");
    }
  }
  return `${blocks.join("\n")}\n`;
}

/** What a screen shows about a saved certificate: enough to recognize it. */
export function describeCertificate(pem: string) {
  const cert = new X509Certificate(pem);
  return { fingerprint: cert.fingerprint256, validTo: new Date(cert.validTo).toISOString() };
}

/**
 * TLS options for this mailbox's connections, for imapflow and nodemailer
 * alike. With no saved certificate the usual checks apply unchanged. With one,
 * it's trusted next to the public authorities. A server that presents exactly
 * the saved certificate has proven who it is, whatever name it was reached by
 * (Bridge's names 127.0.0.1, but the container calls it host.docker.internal);
 * for any other certificate the name must match as always.
 */
export function mailTls(box: Pick<Mailbox, "certificate">): { tls?: tls.ConnectionOptions } {
  const pem = box.certificate;
  if (!pem) return {};
  const blocks = pem.match(BLOCK) ?? [];
  const saved = new Set(blocks.map((b) => new X509Certificate(b).fingerprint256));
  return {
    tls: {
      ca: [...tls.rootCertificates, ...blocks],
      checkServerIdentity: (host, cert) =>
        saved.has(cert.fingerprint256) ? undefined : tls.checkServerIdentity(host, cert),
    },
  };
}
