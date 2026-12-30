import { expect, test } from "bun:test";
import type { InboxSummary } from "../src/lib/api";
import { needsPasswordAgain, startingForm, withPassword } from "../src/lib/inbox-form";
import { MAIL_PROVIDERS } from "../src/lib/mail-providers";

const saved = (over: Partial<InboxSummary> = {}) =>
  ({
    host: "imap.example.com",
    port: 993,
    user: "jane@example.com",
    secure: true,
    send: { host: "smtp.example.com", port: 465, secure: true },
    signedInWith: null,
    certificate: null,
    ...over,
  }) as InboxSummary;

test("a new inbox starts with its provider's servers, and sends", () => {
  const gmail = MAIL_PROVIDERS.find((p) => p.id === "gmail");
  const form = startingForm(gmail, null, "jane@gmail.com");
  expect(form).toMatchObject({ host: "imap.gmail.com", port: "993", user: "jane@gmail.com", sends: true });
  expect(startingForm(undefined, null, "")).toMatchObject({ host: "", port: "993", sendPort: "465", sends: true });
});

test("a saved inbox keeps its own servers, and doesn't start sending", () => {
  const form = startingForm(undefined, saved({ send: null }), "other@example.com");
  expect(form).toMatchObject({ host: "imap.example.com", user: "jane@example.com", sends: false });
});

test("the password is asked again only for a new server or user", () => {
  const kept = saved();
  const form = startingForm(undefined, kept, "");
  expect(needsPasswordAgain(form, kept)).toBe(false);
  expect(needsPasswordAgain({ ...form, host: "IMAP.example.com " }, kept)).toBe(false);
  expect(needsPasswordAgain({ ...form, host: "imap.other.com" }, kept)).toBe(true);
  expect(needsPasswordAgain({ ...form, user: "sam@example.com" }, kept)).toBe(true);
  expect(needsPasswordAgain({ ...form, sendHost: "smtp.other.com" }, kept)).toBe(true);
  expect(needsPasswordAgain({ ...form, sendHost: "smtp.other.com", sends: false }, kept)).toBe(false);
});

test("an inbox signed in on Microsoft's page has no password to keep", () => {
  expect(withPassword(saved({ signedInWith: "microsoft" }))).toBeNull();
  expect(withPassword(saved())?.host).toBe("imap.example.com");
});
