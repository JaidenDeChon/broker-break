import { expect, test } from "bun:test";
import { MAIL_PROVIDERS, providerName, providerOf, providerOfAddress } from "../src/lib/mail-providers";

test("an address picks its provider, and one on someone's own domain picks none", () => {
  expect(providerOfAddress("jane.optout@gmail.com")?.id).toBe("gmail");
  expect(providerOfAddress("Jane@Hotmail.com")?.id).toBe("outlook");
  expect(providerOfAddress("jane@proton.me")?.id).toBe("proton");
  expect(providerOfAddress("jane@example.com")).toBeUndefined();
  expect(providerOfAddress("")).toBeUndefined();
});

test("a saved server shows its provider's name, or its own", () => {
  expect(providerOf("IMAP.gmail.com ")?.id).toBe("gmail");
  expect(providerName("imap.fastmail.com")).toBe("Fastmail");
  expect(providerName("imap.example.com")).toBe("imap.example.com");
});

test("every provider can be connected: a password with where to get it, or a sign-in", () => {
  for (const p of MAIL_PROVIDERS) expect(Boolean(p.password?.link || p.signIn?.only)).toBe(true);
});
