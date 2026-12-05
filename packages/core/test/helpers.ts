import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Paths } from "../src/config";

export function tempPaths(): Paths & { cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "pd-test-"));
  return {
    dataDir: join(root, "data"),
    keyFile: join(root, "secrets", "vault.key"),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
