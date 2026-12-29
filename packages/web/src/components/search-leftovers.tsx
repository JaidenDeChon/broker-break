import { ExternalLink, SearchX } from "lucide-react";
import { useState } from "react";
import { type Person, type SearchLeftovers, useReveal } from "../lib/api";
import { shortDate } from "../lib/utils";
import { Loading } from "./page";
import { Button } from "./ui/button";
import { CopyButton } from "./ui/copy-button";

/**
 * Pages a site took down that a search engine may go on showing for a while.
 * They drop out by themselves; this is for anyone who wants it faster. Looking
 * is logged, since the addresses hold names.
 */
export function SearchLeftoversPanel({ person }: { person: Person }) {
  const [open, setOpen] = useState(false);
  const d = useReveal<SearchLeftovers>(open ? `/people/${encodeURIComponent(person.id)}/search-leftovers` : null);
  return (
    <section
      aria-labelledby="leftovers-heading"
      className="flex flex-col gap-3 rounded-xl border bg-card p-5 shadow-sm"
    >
      <div>
        <h2 id="leftovers-heading" className="font-semibold">
          Removed, but still in a search?
        </h2>
        <p className="text-sm text-muted-foreground">
          Google and Bing can show a page for some weeks after it's gone. It drops out by itself. To speed it up, paste
          the old address into their form.
        </p>
      </div>
      {!open ? (
        <Button variant="outline" size="sm" className="self-start" onClick={() => setOpen(true)}>
          <SearchX aria-hidden /> Show the removed pages
        </Button>
      ) : !d.data ? (
        <Loading error={d.error} />
      ) : d.data.pages.length ? (
        <>
          <p className="flex flex-wrap gap-x-4 text-sm">
            {d.data.forms.map((f) => (
              <a
                key={f.engine}
                href={f.link}
                target="_blank"
                rel="noreferrer noopener"
                className="inline-flex items-center gap-1 text-primary underline"
              >
                {f.name}'s form <ExternalLink aria-hidden className="size-3" />
                <span className="sr-only">(opens in a new tab)</span>
              </a>
            ))}
          </p>
          <ul className="divide-y rounded-lg border text-sm">
            {d.data.pages.map((p) => (
              <li key={p.listingId} className="flex flex-wrap items-center gap-3 p-3">
                <div className="min-w-0 flex-1 basis-60">
                  <span className="font-medium">{p.broker}</span>
                  <span className="text-muted-foreground"> · removed {shortDate(p.removedAt)}</span>
                  <span className="block break-all text-xs text-muted-foreground">{p.url}</span>
                </div>
                <CopyButton text={p.url} label="Copy address" />
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="text-sm text-muted-foreground">Nothing was removed in the last 90 days.</p>
      )}
    </section>
  );
}
