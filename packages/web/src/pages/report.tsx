import { Printer, Share2 } from "lucide-react";
import { useState } from "react";
import { Loading, Page } from "../components/page";
import { PersonFilter, usePersonFilter } from "../components/person-filter";
import { Button } from "../components/ui/button";
import { CopyButton } from "../components/ui/copy-button";
import { Sheet } from "../components/ui/sheet";
import { Table, Td, Th } from "../components/ui/table";
import { type PersonReport, type ShareableReport, useReveal } from "../lib/api";
import { STATUS_LABEL } from "../lib/lanes";
import { dateTime, humanize, methodLabel, shortDate } from "../lib/utils";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-xl font-semibold break-after-avoid">{title}</h3>
      {children}
    </section>
  );
}

function Report({ personId }: { personId: string }) {
  // Opening a report is logged, so it's fetched once rather than on every refocus or change elsewhere.
  const r = useReveal<PersonReport>(`/people/${personId}/report`);
  if (!r.data) return <Loading error={r.error} />;
  const d = r.data;
  return (
    <article className="flex flex-col gap-8" aria-label={`Report for ${d.person.displayName}`}>
      <header>
        <h2 className="text-2xl font-semibold">{d.person.displayName}</h2>
        <p className="text-sm text-muted-foreground">
          Made {dateTime(d.generatedAt)}. {d.totals.listings} listings found, {d.totals.removed} removed,{" "}
          {d.totals.sent} opt-out requests sent
          {d.totals.requests > d.totals.sent ? ` (${d.totals.requests - d.totals.sent} more tried but not sent)` : ""}.
        </p>
      </header>

      <Section title="Opt-out requests">
        {d.requests.length ? (
          <Table>
            <thead>
              <tr>
                <Th>Date</Th>
                <Th>Site</Th>
                <Th>How</Th>
                <Th>Result</Th>
                <Th>Confirmation</Th>
                <Th>Outcome</Th>
              </tr>
            </thead>
            <tbody>
              {d.requests.map((q) => (
                <tr key={q.id}>
                  <Td className="tabular-nums">{shortDate(q.at)}</Td>
                  <Td>
                    {q.broker}
                    {q.domain ? <span className="block text-xs text-muted-foreground">{q.domain}</span> : null}
                  </Td>
                  <Td>{methodLabel(q.method)}</Td>
                  <Td>{q.result ? humanize(q.result) : "In progress"}</Td>
                  <Td className="font-mono text-xs">{q.confirmationRef ?? ""}</Td>
                  <Td>
                    {q.outcome ? (
                      `${humanize(q.outcome)}, ${shortDate(q.outcomeAt)}`
                    ) : (
                      <span className="text-muted-foreground">Not checked yet</span>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        ) : (
          <p className="text-muted-foreground">No requests sent yet.</p>
        )}
      </Section>

      <Section title="Listings">
        {d.listings.length ? (
          <Table>
            <thead>
              <tr>
                <Th>Site</Th>
                <Th>Status</Th>
                <Th>First seen</Th>
                <Th>Since</Th>
              </tr>
            </thead>
            <tbody>
              {d.listings.map((l) => (
                <tr key={l.id}>
                  <Td>
                    {l.broker}
                    {l.domain ? <span className="block text-xs text-muted-foreground">{l.domain}</span> : null}
                  </Td>
                  <Td>{STATUS_LABEL[l.status]}</Td>
                  <Td className="tabular-nums">{shortDate(l.firstSeen)}</Td>
                  <Td className="tabular-nums">{shortDate(l.statusChangedAt)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        ) : (
          <p className="text-muted-foreground">Nothing found yet.</p>
        )}
      </Section>

      <Section title="Data breaches">
        {d.breaches.length ? (
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {d.breaches.map((b) => (
              <li key={`${b.name}-${b.firstSeen}`}>
                <span className="font-medium">{b.title}</span>
                {b.breachDate ? ` (${b.breachDate.slice(0, 4)})` : ""}
                {b.dataClasses.length ? `: ${b.dataClasses.join(", ").toLowerCase()}` : ""}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground">None on record.</p>
        )}
      </Section>

      <Section title="Credit freezes">
        <ul className="list-disc space-y-1 pl-5 text-sm">
          {d.freezes.map((f) => (
            <li key={f.id}>
              {f.name}: {f.frozenAt ? `frozen ${shortDate(f.frozenAt)}` : "not frozen"}
            </li>
          ))}
        </ul>
      </Section>
    </article>
  );
}

/** A version to post or send to anyone: companies, dates and counts, and nothing about the person. */
function ShareSheet({ personId, onClose }: { personId: string | null; onClose: () => void }) {
  const d = useReveal<ShareableReport>(personId ? `/people/${encodeURIComponent(personId)}/report/shareable` : null);
  return (
    <Sheet
      open={Boolean(personId)}
      onClose={onClose}
      title="A report to share"
      description="It names companies, dates and counts. It leaves out the person's name, state, listings and confirmation numbers, so it's fine to post."
    >
      {d.data ? (
        <div className="flex flex-col gap-3">
          <CopyButton text={d.data.text} label="Copy the report" />
          <pre className="whitespace-pre-wrap rounded-lg border bg-muted/40 p-4 text-sm">{d.data.text}</pre>
        </div>
      ) : (
        <Loading error={d.error} />
      )}
    </Sheet>
  );
}

export function ReportPage() {
  const person = usePersonFilter();
  const [sharing, setSharing] = useState<string | null>(null);
  return (
    <Page
      title="Report"
      intro="Everything sent on one person's behalf, with dates and outcomes. Print it or save it as a PDF to keep a record. It has no listing links or personal details beyond the name, but it does show confirmation numbers."
      actions={
        <div className="flex items-center gap-3 print:hidden">
          <PersonFilter />
          <Button variant="outline" disabled={!person} onClick={() => setSharing(person ?? null)}>
            <Share2 aria-hidden /> Share
          </Button>
          <Button variant="outline" disabled={!person} onClick={() => window.print()}>
            <Printer aria-hidden /> Print
          </Button>
        </div>
      }
    >
      {person ? (
        <Report personId={person} />
      ) : (
        <p className="text-muted-foreground">Choose a person to see their report.</p>
      )}
      <ShareSheet personId={sharing} onClose={() => setSharing(null)} />
    </Page>
  );
}
