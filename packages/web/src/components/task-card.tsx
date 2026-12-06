import { api, type Task, useChange } from "../lib/api";
import { useNames } from "../lib/people";
import { humanize, shortDate } from "../lib/utils";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { FormError } from "./ui/form";

const KIND_LABEL: Record<Task["kind"], string> = {
  review_match: "Is this them?",
  approve: "OK to send the ID?",
  captcha: "Solve a puzzle",
  phone: "Make a call",
  id_upload: "Upload an ID",
  payment: "Payment asked",
  manual: "Do it by hand",
  recheck: "Check by hand",
  notice: "Heads up",
  off_catalog: "Not in the catalog",
  setup: "One-time setup",
  draft_review: "Use this draft?",
};

/** A step waiting on a person, with its answers as buttons. */
export function TaskCard({ task, onOpenListing }: { task: Task; onOpenListing?: (id: string) => void }) {
  const { personName, broker } = useNames();
  const done = useChange((decision: string) => api(`/tasks/${task.id}/done`, { method: "POST", body: { decision } }));
  const b = broker(task.brokerSlug);
  return (
    <article
      aria-labelledby={`task-${task.id}`}
      className="flex flex-col gap-2 rounded-xl border bg-card p-4 shadow-sm"
    >
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge className="border-lane-needs text-lane-needs">{KIND_LABEL[task.kind]}</Badge>
        <span id={`task-${task.id}`} className="font-medium">
          {personName(task.personId)}
          {b ? <span className="sr-only">, {b.domain}</span> : null}
        </span>
        {b ? <span className="text-muted-foreground">{b.domain}</span> : null}
        <span className="ml-auto text-xs text-muted-foreground">{shortDate(task.createdAt)}</span>
      </div>
      {task.notes ? <p className="text-sm">{task.notes}</p> : null}
      {task.doneAt ? (
        <p className="text-sm text-muted-foreground">
          Answered {task.decision ? humanize(task.decision).toLowerCase() : "done"} on {shortDate(task.doneAt)}.
        </p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {task.decisions.map((d, i) => (
            <Button
              key={d}
              size="sm"
              variant={i === 0 ? "default" : "outline"}
              disabled={done.isPending}
              onClick={() => done.mutate(d)}
            >
              {humanize(d)}
            </Button>
          ))}
          {task.listingId && onOpenListing ? (
            <Button size="sm" variant="ghost" onClick={() => onOpenListing(task.listingId!)}>
              See the listing
            </Button>
          ) : null}
        </div>
      )}
      <FormError error={done.error} />
    </article>
  );
}
