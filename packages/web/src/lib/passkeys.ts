import { browserSupportsWebAuthn, startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { api } from "./api";

/**
 * The browser half of passkeys. The server makes each challenge and checks
 * each answer; this only hands them to the browser's passkey prompt.
 */

/** Browsers only offer passkeys at a name (localhost), never at an IP address like 127.0.0.1. */
export const passkeysWork = () => browserSupportsWebAuthn() && !/^(\d+\.){3}\d+$|^\[/.test(location.hostname);

/** The browser's own errors, in plain words. A cancelled prompt isn't worth more than a nudge. */
function friendly(e: unknown): Error {
  const name = e instanceof Error ? e.name : "";
  if (name === "NotAllowedError" || name === "AbortError") return new Error("The passkey prompt was closed.");
  if (name === "InvalidStateError") return new Error("That device already has a passkey for this dashboard.");
  return e instanceof Error ? e : new Error("Something went wrong with the passkey.");
}

export async function signInWithPasskey() {
  const options = await api<Parameters<typeof startAuthentication>[0]["optionsJSON"]>("/passkey/options", {
    method: "POST",
    body: {},
  });
  const response = await startAuthentication({ optionsJSON: options }).catch((e) => {
    throw friendly(e);
  });
  return api("/passkey/login", { method: "POST", body: { response } });
}

export async function addPasskey(password: string, name: string) {
  const options = await api<Parameters<typeof startRegistration>[0]["optionsJSON"]>("/passkeys/options", {
    method: "POST",
    body: { password },
  });
  const response = await startRegistration({ optionsJSON: options }).catch((e) => {
    throw friendly(e);
  });
  return api("/passkeys", { method: "POST", body: { name, response } });
}

/** A name for the passkey that says which device made it. */
export function deviceName(): string {
  const ua = navigator.userAgent;
  const os = /iPhone|iPad/.test(ua)
    ? "iPhone or iPad"
    : /Android/.test(ua)
      ? "Android"
      : /Mac/.test(ua)
        ? "Mac"
        : /Windows/.test(ua)
          ? "Windows"
          : /Linux/.test(ua)
            ? "Linux"
            : "This device";
  return `${os} passkey`;
}
