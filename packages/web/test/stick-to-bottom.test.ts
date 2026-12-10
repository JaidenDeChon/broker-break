import { describe, expect, test } from "bun:test";
import { atBottom } from "../src/lib/stick-to-bottom";

describe("log stick-to-bottom", () => {
  test("resting at the end counts as the bottom", () => {
    expect(atBottom({ scrollHeight: 1000, scrollTop: 800, clientHeight: 200 })).toBe(true);
    // A few pixels short (zoom rounding) still follows.
    expect(atBottom({ scrollHeight: 1000, scrollTop: 790, clientHeight: 200 })).toBe(true);
  });

  test("scrolled up to read does not", () => {
    expect(atBottom({ scrollHeight: 1000, scrollTop: 500, clientHeight: 200 })).toBe(false);
  });

  test("a box with nothing to scroll is at the bottom", () => {
    expect(atBottom({ scrollHeight: 100, scrollTop: 0, clientHeight: 200 })).toBe(true);
  });
});
