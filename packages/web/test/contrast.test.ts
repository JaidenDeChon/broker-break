import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { THEMES } from "../src/lib/themes";

/** WCAG 2 contrast for the six themes, read straight from index.css. */

const css = readFileSync(join(import.meta.dir, "..", "src", "index.css"), "utf8");

function themeVars(id: string): Record<string, string> {
  const block = css.match(new RegExp(`\\[data-theme="${id}"\\]\\s*\\{([^}]*)\\}`))?.[1];
  if (!block) throw new Error(`no block for ${id}`);
  return Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1]!, m[2]!]));
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const TEXT = ["foreground", "muted-foreground", "primary", "destructive"];
const LANES = ["found", "submitted", "needs", "removed", "reappeared", "failed"].map((l) => `lane-${l}`);
const SURFACES = ["background", "card", "muted"];

describe("theme contrast", () => {
  for (const { id } of THEMES) {
    const v = themeVars(id);
    const min = id.startsWith("hc-") ? 7 : 4.5;
    test(`${id}: text meets ${min === 7 ? "AAA" : "AA"}`, () => {
      const failures: string[] = [];
      for (const fg of [...TEXT, ...LANES])
        for (const bg of SURFACES) {
          const ratio = contrast(v[fg]!, v[bg]!);
          if (ratio < min) failures.push(`${fg} on ${bg}: ${ratio.toFixed(2)}`);
        }
      // The focus ring must stand out from every surface (WCAG 1.4.11).
      for (const bg of SURFACES) {
        const ratio = contrast(v.ring!, v[bg]!);
        if (ratio < 3) failures.push(`ring on ${bg}: ${ratio.toFixed(2)}`);
      }
      // The active nav item and soft chips: text and primary on primary-soft.
      for (const fg of ["foreground", "primary"]) {
        const ratio = contrast(v[fg]!, v["primary-soft"]!);
        if (ratio < min) failures.push(`${fg} on primary-soft: ${ratio.toFixed(2)}`);
      }
      // The logo glyph on both ends of its gradient is a graphic: 3:1 (WCAG 1.4.11).
      for (const end of ["brand-from", "brand-to"]) {
        const ratio = contrast(v["brand-ink"]!, v[end]!);
        if (ratio < 3) failures.push(`brand-ink on ${end}: ${ratio.toFixed(2)}`);
      }
      // The brand gradient also fills data bars on a muted track: 3:1 so a short bar still shows (WCAG 1.4.11).
      for (const end of ["brand-from", "brand-to"]) {
        const ratio = contrast(v[end]!, v.muted!);
        if (ratio < 3) failures.push(`${end} on muted: ${ratio.toFixed(2)}`);
      }
      const button = contrast(v["primary-foreground"]!, v.primary!);
      if (button < min) failures.push(`primary-foreground on primary: ${button.toFixed(2)}`);
      // Control borders (inputs, checkboxes) need 3:1 to be seen (WCAG 1.4.11).
      for (const bg of ["background", "card"]) {
        const ratio = contrast(v.input!, v[bg]!);
        if (ratio < 3) failures.push(`input border on ${bg}: ${ratio.toFixed(2)}`);
      }
      expect(failures).toEqual([]);
    });
  }
});
