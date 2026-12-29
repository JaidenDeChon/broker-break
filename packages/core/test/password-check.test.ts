import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { passwordLeaks } from "../src/password-check";

const PASSWORD = "not-a-real-password";
const HASH = createHash("sha1").update(PASSWORD).digest("hex").toUpperCase();
const PADDING = `${"0".repeat(35)}:0`;

function answering(text: string, status = 200) {
  const asked: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    asked.push({ url, init });
    return new Response(text, { status });
  }) as unknown as typeof fetch;
  return { f, asked };
}

describe("the password leak check", () => {
  test("sends five characters of the fingerprint and matches the rest here", async () => {
    const { f, asked } = answering(`${PADDING}\r\n${HASH.slice(5)}:42\r\n`);
    expect(await passwordLeaks(PASSWORD, f)).toBe(42);
    expect(asked[0]!.url).toBe(`https://api.pwnedpasswords.com/range/${HASH.slice(0, 5)}`);
    expect((asked[0]!.init.headers as Record<string, string>)["add-padding"]).toBe("true");
    const sent = JSON.stringify(asked);
    expect(sent).not.toContain(PASSWORD);
    expect(sent).not.toContain(HASH.slice(0, 6));
  });

  test("an unknown password, or only its padding line, counts 0", async () => {
    expect(await passwordLeaks(PASSWORD, answering(PADDING).f)).toBe(0);
    expect(await passwordLeaks(PASSWORD, answering(`${HASH.slice(5)}:0`).f)).toBe(0);
  });

  test("an answer that isn't the list is an error, never a clean result", async () => {
    for (const [text, status] of [
      ["<html>Sign in to Wi-Fi</html>", 200],
      ["", 200],
      [PADDING, 503],
    ] as const) {
      await expect(passwordLeaks(PASSWORD, answering(text, status).f)).rejects.toMatchObject({
        code: "password_check_failed",
      });
    }
    const down = (async () => {
      throw new Error(`failed for ${HASH}`);
    }) as unknown as typeof fetch;
    const e = await passwordLeaks(PASSWORD, down).catch((x: Error) => x);
    expect(String(e)).not.toContain(HASH);
    await expect(passwordLeaks("", down)).rejects.toMatchObject({ code: "password_required" });
  });
});
