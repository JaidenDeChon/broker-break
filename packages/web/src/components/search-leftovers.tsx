import { SearchX } from "lucide-react";
import { useState } from "react";
import { type Person, type SearchLeftovers, useReveal } from "../lib/api";
import { shortDate } from "../lib/utils";
import { Out } from "./integrations";
import { Loading } from "./page";
import { Button } from "./ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card";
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
    <Card aria-labelledby="leftovers-heading">
      <CardHeader>
        <CardTitle id="leftovers-heading">Removed, but still in a search?</CardTitle>
        <CardDescription>
          Google and Bing can show a page for some weeks after it's gone. It drops out by itself. To speed it up, paste
          the old address into their form.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          aria-expanded={open}
          aria-controls="leftovers-list"
          onClick={() => setOpen((o) => !o)}
        >
          <SearchX aria-hidden /> {open ? "Hide" : "Show"} the removed pages
        </Button>
        <div id="leftovers-list" aria-live="polite" className="flex flex-col gap-3">
          {!open ? null : !d.data ? (
            <Loading error={d.error} />
          ) : d.data.pages.length ? (
            <>
              <p className="flex flex-wrap gap-x-4 text-sm">
                {d.data.forms.map((f) => (
                  <Out key={f.engine} href={f.link}>
                    {f.name}'s form
                  </Out>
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
            <p className="text-sm text-muted-foreground">Nothing was removed in the last {d.data.days} days.</p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
