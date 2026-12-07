import { Check, CircleDashed, Clock, Minus } from "lucide-react";
import type { Task } from "../lib/api";
import { cn, shortDate } from "../lib/utils";

type Step = NonNullable<Task["ladder"]>[number];

const ICON = { done: Check, skipped: Minus, waiting: Clock, later: CircleDashed } as const;
const STATE_LABEL = { done: "Done", skipped: "Didn't apply", waiting: "Waiting on you", later: "Later" } as const;

/**
 * How far a blocked site has come along the steps for getting past it: the
 * visit, two CAPTCHA tries, the handoff, and the retry after an update.
 */
export function BlockLadder({ steps }: { steps: Step[] }) {
  const reached = steps.filter((s) => s.state !== "later").length;
  return (
    <details className="group rounded-md border bg-muted/40 px-3 py-2 text-sm">
      <summary className="cursor-pointer select-none font-medium">
        What the agent tried{" "}
        <span className="font-normal text-muted-foreground">
          (step {reached} of {steps.length})
        </span>
      </summary>
      <ol className="mt-2 flex flex-col gap-2">
        {steps.map((s) => {
          const Icon = ICON[s.state];
          return (
            <li key={s.step} className="flex gap-2">
              <Icon
                aria-hidden
                className={cn(
                  "mt-0.5 size-4 shrink-0",
                  s.state === "done" && "text-lane-removed",
                  s.state === "waiting" && "text-lane-needs",
                  (s.state === "skipped" || s.state === "later") && "text-muted-foreground",
                )}
              />
              <span className="flex flex-col">
                <span className={cn(s.state === "later" && "text-muted-foreground")}>
                  {s.step}
                  <span className="sr-only">: {STATE_LABEL[s.state]}</span>
                  {s.at ? <span className="text-xs text-muted-foreground"> · {shortDate(s.at)}</span> : null}
                </span>
                <span className="text-xs text-muted-foreground">{s.detail}</span>
              </span>
            </li>
          );
        })}
      </ol>
    </details>
  );
}
