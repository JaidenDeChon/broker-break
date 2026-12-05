import { beforeAll, describe, expect, test } from "bun:test";
import { fromRecoveryCode, generateKey, parseKey, sodiumReady, toRecoveryCode, Vault } from "../src/vault";

beforeAll(async () => {
  await sodiumReady;
});

describe("vault", () => {
  test("seals and opens a value", () => {
    const v = new Vault(generateKey());
    const sealed = v.seal("602-555-0100", "identifier.value.phone");
    expect(sealed).toStartWith("v1.");
    expect(sealed).not.toContain("555");
    expect(v.open(sealed, "identifier.value.phone")).toBe("602-555-0100");
  });

  test("the same value seals differently each time", () => {
    const v = new Vault(generateKey());
    expect(v.seal("a", "c")).not.toBe(v.seal("a", "c"));
  });

  test("a value can't be opened under another context", () => {
    const v = new Vault(generateKey());
    const sealed = v.seal("jane@example.com", "identifier.value.email");
    expect(() => v.open(sealed, "identifier.value.phone")).toThrow(/decrypt/);
  });

  test("a value can't be opened with another key", () => {
    const sealed = new Vault(generateKey()).seal("x", "c");
    expect(() => new Vault(generateKey()).open(sealed, "c")).toThrow(/decrypt/);
  });

  test("recovery code round-trips and tolerates formatting", () => {
    const key = generateKey();
    const code = toRecoveryCode(key);
    expect(code).toMatch(/^([0-9A-Z]{4}-){13}[0-9A-Z]{4}$/);
    expect(fromRecoveryCode(code)).toEqual(key);
    expect(fromRecoveryCode(code.toLowerCase().replace(/-/g, " "))).toEqual(key);
  });

  test("recovery code rejects a typo", () => {
    const code = toRecoveryCode(generateKey());
    const typo = (code[0] === "A" ? "B" : "A") + code.slice(1);
    expect(() => fromRecoveryCode(typo)).toThrow(/check out/);
  });

  test("key file must hold 32 bytes", () => {
    expect(() => parseKey(btoa("short"))).toThrow(/32 bytes/);
  });
});
