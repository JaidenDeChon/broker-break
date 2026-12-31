import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The page script that hides ad walls by itself, which the MCP server loads for every tab. */
export const HIDE_WALLS_SCRIPT = join(import.meta.dir, "hide-walls.cjs");
/** In a run's output folder: the walls it hid (hide-walls.cjs). */
export const WALL_NOTE = ".ad-walls";

interface WallNote {
  walls: Record<string, { words: string; times: number }>;
  problem: string | null;
}

const count = (n: number, one: string) => (n === 1 ? `1 ${one}` : `${n} ${one}s`);

/** The ad walls a run's browser hid by itself, as notes for the run's log. */
export function wallNotes(outputDir: string): { summary: string; body: string }[] {
  const file = join(outputDir, WALL_NOTE);
  if (!existsSync(file)) return [];
  const { walls, problem } = JSON.parse(readFileSync(file, "utf8")) as WallNote;
  const sites = Object.entries(walls);
  return [
    ...(sites.length
      ? [
          {
            summary: `Hid the ad wall on ${count(sites.length, "site")}`,
            body: sites
              .map(
                ([host, w]) =>
                  `${host}: ${w.words}${w.times > 1 ? `. It came back, and was hidden ${w.times} times` : ""}`,
              )
              .join("\n"),
          },
        ]
      : []),
    ...(problem
      ? [
          {
            summary: "Couldn't look for an ad wall on a page",
            body: `The agent can still clear one itself. What went wrong:\n${problem}`,
          },
        ]
      : []),
  ];
}
