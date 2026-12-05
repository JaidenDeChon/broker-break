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

  const slugs = new Set(brokers.map((b) => b.slug));
  for (const b of brokers) {
    if (b.parent && !slugs.has(b.parent)) {
      problems.push({ file: `${b.slug}.yaml`, path: "parent", message: `parent "${b.parent}" isn't in the catalog` });
    }
  }
  return { brokers, problems };
}
