import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCatalog } from "../src/catalog/load";
import { coversJurisdiction } from "../src/catalog/schema";

const good = `
slug: examplebroker
name: Example Broker
domain: examplebroker.com
category: people_search
tier: 1
search:
  url: https://examplebroker.com/search?name={first}+{last}&state={state}
  by: [name]
  match_hints: [age, city, relatives]
opt_out:
  method: form
  url: https://examplebroker.com/optout
  needs: [listing_url, optout_email]
  needs_email_confirm: true
recheck_days: 30
sources:
  - title: Example source
    url: https://example.org/source
`;

function catalog(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "pd-catalog-"));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return loadCatalog(dir);
}

describe("broker catalog", () => {
  test("loads a valid file and applies defaults", () => {
    const { brokers, problems } = catalog({ "examplebroker.yaml": good });
    expect(problems).toEqual([]);
    // No list: a national site, covering every enabled state (including ones enabled later).
    expect(brokers[0]?.jurisdictions).toBeUndefined();
    expect(coversJurisdiction(brokers[0]!, "TX")).toBe(true);
    expect(coversJurisdiction({ ...brokers[0]!, jurisdictions: ["CA"] }, "TX")).toBe(false);
    expect(brokers[0]?.opt_out.legal_basis).toBe("voluntary");
  });

  test("skips templates that start with an underscore", () => {
    expect(catalog({ "_template.yaml": "not: valid" }).brokers).toEqual([]);
  });

  test("reports a slug that doesn't match the file name", () => {
    const { problems } = catalog({ "other.yaml": good });
    expect(problems[0]?.path).toBe("slug");
  });

  test("reports unknown placeholders, missing urls, unknown parents and unknown keys", () => {
    const bad = good
      .replace("{state}", "{ssn}")
      .replace("  url: https://examplebroker.com/optout\n", "")
      .replace("tier: 1", "tier: 1\nparent: nobody\nsurprise: true");
    const paths = catalog({ "examplebroker.yaml": bad }).problems.map((p) => p.path || p.message);
    expect(paths).toContain("search.url");
    expect(paths).toContain("opt_out.url");
    expect(paths.some((p) => p === "" || p.includes("surprise"))).toBe(true);
  });

  test("reports a parent that opts out through a parent of its own", () => {
    const child = (slug: string, parent: string) =>
      good
        .replaceAll("examplebroker", slug)
        .replace("tier: 1", `tier: 1\nparent: ${parent}`)
        .replace(/ {2}method: form[\s\S]*?(?=recheck_days)/, "  method: parent\n");
    const { problems } = catalog({ "a.yaml": child("a", "b"), "b.yaml": child("b", "a") });
    expect(problems.map((p) => p.message)).toContain(
      'parent "b" opts out through its own parent; name the site that has the opt-out',
    );
  });

  test("reports two files for the same site", () => {
    const { problems } = catalog({
      "examplebroker.yaml": good,
      "other.yaml": good.replace("slug: examplebroker", "slug: other"),
    });
    expect(problems).toContainEqual({
      file: "other.yaml",
      path: "domain",
      message: "examplebroker.com is already examplebroker.yaml",
    });
  });

  test("reports a parent that isn't in the catalog", () => {
    const { problems } = catalog({ "examplebroker.yaml": good.replace("tier: 1", "tier: 1\nparent: nobody") });
    expect(problems).toEqual([
      { file: "examplebroker.yaml", path: "parent", message: 'parent "nobody" isn\'t in the catalog' },
    ]);
  });
});
