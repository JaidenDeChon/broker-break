import { describe, expect, test } from "bun:test";
import { allowedTransitions, assertTransition, canTransition } from "../src/listing-status";

describe("listing status", () => {
  test("follows the happy path", () => {
    const path = [
      "found",
      "pending_approval",
      "submitted",
      "awaiting_confirmation",
      "removed",
      "reappeared",
      "submitted",
    ] as const;
    for (let i = 1; i < path.length; i++) expect(canTransition(path[i - 1]!, path[i]!)).toBe(true);
  });

  test("open steps can end in needs_human or failed", () => {
    for (const s of ["found", "submitted", "awaiting_confirmation", "reappeared"] as const) {
      expect(allowedTransitions(s)).toContain("needs_human");
      expect(allowedTransitions(s)).toContain("failed");
    }
  });

  test("a removed listing can only reappear", () => {
    expect(allowedTransitions("removed")).toEqual(["reappeared"]);
    expect(() => assertTransition("removed", "submitted")).toThrow(/can't move/);
  });
});
