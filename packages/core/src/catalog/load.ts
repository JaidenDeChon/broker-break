import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parse } from "yaml";
import { type BrokerEntry, brokerSchema } from "./schema";

export interface CatalogProblem {
  file: string;
  path: string;
  message: string;
}

export interface Catalog {
  brokers: BrokerEntry[];
  problems: CatalogProblem[];
}

/** Reads every brokers/*.yaml file. Files starting with "_" are templates and skipped. */
export function loadCatalog(dir: string): Catalog {
  const brokers: BrokerEntry[] = [];
  const problems: CatalogProblem[] = [];
  const files = readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f) && !f.startsWith("_"))
    .sort();

  for (const f of files) {
    const file = join(dir, f);
    let raw: unknown;
    try {
      raw = parse(readFileSync(file, "utf8"));
    } catch (e) {
      problems.push({ file: f, path: "", message: `YAML error: ${(e as Error).message}` });
      continue;
    }
    const parsed = brokerSchema.safeParse(raw);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        problems.push({ file: f, path: issue.path.join("."), message: issue.message });
      }
      continue;
    }
    if (parsed.data.slug !== basename(f).replace(/\.ya?ml$/, "")) {
      problems.push({ file: f, path: "slug", message: `slug "${parsed.data.slug}" must match the file name` });
    }
    brokers.push(parsed.data);
  }

  const bySlug = new Map(brokers.map((b) => [b.slug, b]));
  const byDomain = new Map<string, string>();
  for (const b of brokers) {
    const other = byDomain.get(b.domain);
    if (other) {
      problems.push({ file: `${b.slug}.yaml`, path: "domain", message: `${b.domain} is already ${other}.yaml` });
    }
    byDomain.set(b.domain, b.slug);
    const parent = b.parent ? bySlug.get(b.parent) : undefined;
    if (b.parent && !parent) {
      problems.push({ file: `${b.slug}.yaml`, path: "parent", message: `parent "${b.parent}" isn't in the catalog` });
    } else if (b.opt_out.method === "parent" && parent?.opt_out.method === "parent") {
      problems.push({
        file: `${b.slug}.yaml`,
        path: "parent",
        message: `parent "${b.parent}" opts out through its own parent; name the site that has the opt-out`,
      });
    }
  }
  return { brokers, problems };
}
