import { XCircle } from "lucide-react";
import type { ReactNode } from "react";

export function Page({
  title,
  intro,
  actions,
  children,
}: {
  title: string;
  intro?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="mx-auto flex w-full max-w-7xl animate-rise flex-col gap-6 p-4 md:p-8 md:pt-10">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
          {intro ? <p className="mt-1 max-w-prose text-muted-foreground">{intro}</p> : null}
        </div>
        {actions}
      </header>
      {children}
    </div>
  );
}

/** Something that went wrong, said above the page whichever page is open. */
export function PageNotice({ title, actions, children }: { title: string; actions?: ReactNode; children?: ReactNode }) {
  return (
    <div className="mx-auto w-full max-w-7xl px-4 pt-4 md:px-8">
      <div
        role="alert"
        className="flex flex-wrap items-start gap-3 rounded-xl border border-destructive/50 bg-card px-4 py-3 text-sm shadow-xs"
      >
        <XCircle aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
        <span className="min-w-0 flex-1 basis-64">
          <span className="font-medium">{title}</span> {children}
        </span>
        {actions ? <span className="flex gap-2">{actions}</span> : null}
      </div>
    </div>
  );
}

/** Loading and error states for a query, so pages don't each write their own. */
export function Loading({ error }: { error?: { message: string } | null }) {
  return error ? (
    <p role="alert" className="text-destructive">
      Couldn't load this: {error.message}
    </p>
  ) : (
    <p className="text-muted-foreground" aria-live="polite">
      Loading…
    </p>
  );
}
