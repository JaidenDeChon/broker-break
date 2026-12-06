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
