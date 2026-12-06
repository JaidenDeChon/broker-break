import { ExternalLink } from "lucide-react";
import { Loading, Page } from "../components/page";
import { PersonFilter, usePersonFilter } from "../components/person-filter";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Checkbox, FormError } from "../components/ui/form";
import { Table, Td, Th } from "../components/ui/table";
import { api, type FreezeRow, type Person, useApi, useChange } from "../lib/api";
import { shortDate } from "../lib/utils";

function PersonChecklist({ personId, name }: { personId: string; name: string }) {
  const rows = useApi<FreezeRow[]>(`/people/${personId}/freeze`);
  const set = useChange((v: { bureau: string; frozen: boolean }) =>
    api(`/people/${personId}/freeze/${v.bureau}`, { method: "PUT", body: { frozen: v.frozen } }),
  );
  if (!rows.data) return <Loading error={rows.error} />;
  const done = rows.data.filter((r) => r.frozenAt).length;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{name}</CardTitle>
        <CardDescription>
          {done} of {rows.data.length} frozen
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Table>
          <thead>
            <tr>
              <Th>Frozen</Th>
              <Th>Bureau</Th>
              <Th>Used for</Th>
              <Th>Freeze it</Th>
            </tr>
          </thead>
          <tbody>
            {rows.data.map((b) => {
              return (
                <tr key={b.id}>
                  <Td>
                    <Checkbox
                      aria-label={`${b.name} frozen for ${name}`}
                      checked={Boolean(b.frozenAt)}
                      disabled={set.isPending}
                      onChange={(e) => set.mutate({ bureau: b.id, frozen: e.target.checked })}
                    />
                    {b.frozenAt ? (
                      <span className="ml-2 text-xs text-muted-foreground">{shortDate(b.frozenAt)}</span>
                    ) : null}
                  </Td>
                  <Td className="font-medium">
                    {b.name}
                    {b.core ? null : <span className="ml-2 text-xs text-muted-foreground">extra</span>}
                  </Td>
                  <Td>{b.covers}</Td>
                  <Td>
                    <a
                      href={b.url}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="inline-flex items-center gap-1 underline"
                    >
                      {b.name} website <ExternalLink className="size-3" aria-hidden />
                      <span className="sr-only">(opens in a new tab)</span>
                    </a>
                    {b.phone ? (
                      <a href={`tel:${b.phone}`} className="ml-3 tabular-nums underline">
                        {b.phone}
                      </a>
                    ) : null}
                  </Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
        <FormError error={set.error} />
      </CardContent>
    </Card>
  );
}

export function FreezePage() {
  const people = useApi<Person[]>("/people");
  const only = usePersonFilter();
  const shown = (people.data ?? []).filter((p) => !only || p.id === only);
  return (
    <Page
      title="Credit freeze"
      intro="Data broker records make it easier for someone to open credit in a person's name. A credit freeze stops that, and it's free."
      actions={<PersonFilter />}
    >
      <Card>
        <CardContent className="flex flex-col gap-3 pt-5 text-sm">
          <p>
            Each person freezes their own file at each bureau, online or by phone, and it's in place within a business
            day. Placing and lifting it is free: by US law at the three main bureaus, and by their own policies at the
            extras. It doesn't hurt their credit score, and their existing cards and loans keep working.
          </p>
          <ul className="list-disc space-y-1 pl-5">
            <li>Start with Equifax, Experian and TransUnion. Almost every lender checks one of these.</li>
            <li>Each bureau sets up an account or a PIN. Keep it somewhere safe: it's what lifts the freeze later.</li>
            <li>
              Applying for credit, a new phone plan or an apartment? Lift the freeze for a few days first. Online or by
              phone, a bureau has to lift it within an hour.
            </li>
            <li>
              Children under 16 can be frozen too, by a parent or guardian. That stops anyone using a child's record.
            </li>
            <li>
              The extras cover phone and utility accounts, bank accounts and some lenders. They're worth doing next.
            </li>
          </ul>
          <p className="text-muted-foreground">
            Tick each one once it's done, so everyone can see where things stand. Broker Break can't place freezes for
            you; that needs the person's own sign-in.
          </p>
        </CardContent>
      </Card>
      {!people.data ? (
        <Loading error={people.error} />
      ) : shown.length ? (
        shown.map((p) => <PersonChecklist key={p.id} personId={p.id} name={p.displayName} />)
      ) : (
        <p className="text-muted-foreground">
          {only ? "That person isn't here any more." : "Add someone under Settings first."}
        </p>
      )}
    </Page>
  );
}
