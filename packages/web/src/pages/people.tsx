import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronRight, Mail, ScanSearch, Wand2 } from "lucide-react";
import { Loading, Page } from "../components/page";
import { AddPerson, identifierSummary, SettingRow } from "../components/people-forms";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { PersonStats } from "../components/widgets";
import { type Jurisdiction, type Person, type PersonCard, type Setting, useApi } from "../lib/api";
import { splitSettings } from "../lib/autopilot";
import { useSetupWizard } from "../lib/setup";

/** One person, with where their campaign stands. The whole card opens their page. */
function PersonTile({ p, home, card }: { p: Person; home: string; card?: PersonCard }) {
  const details = identifierSummary(p);
  return (
    <Link
      to="/people/$personId"
      params={{ personId: p.id }}
      className="group flex h-full flex-col gap-3 rounded-xl border bg-card p-5 shadow-sm transition-shadow hover:shadow-md"
    >
      <span className="flex items-center gap-2">
        <span className="text-lg font-semibold group-hover:underline">{p.displayName}</span>
        <span className="text-sm text-muted-foreground">{home}</span>
        {!p.active ? <Badge>Paused</Badge> : null}
        <ChevronRight aria-hidden className="ml-auto size-4 text-muted-foreground" />
      </span>
      {card ? <PersonStats card={card} /> : null}
      <span className="flex flex-col gap-1 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <ScanSearch aria-hidden className="size-3.5" /> {details || "Nothing to search for yet"}
        </span>
        <span className="flex items-center gap-1.5">
          <Mail aria-hidden className="size-3.5" />
          {p.hasOptOutEmail ? "Opt-out email set" : "No opt-out email"}
          {" · "}
          {p.hasMailbox ? "inbox connected" : "inbox not connected"}
        </span>
      </span>
    </Link>
  );
}

export function PeoplePage() {
  const people = useApi<Person[]>("/people");
  const cards = useApi<PersonCard[]>("/overview");
  const settings = useApi<Setting[]>("/settings");
  const jurisdictions = useApi<Jurisdiction[]>("/jurisdictions");
  const navigate = useNavigate();
  const wizard = useSetupWizard();
  return (
    <Page
      title="People and Campaigns"
      intro="Who to protect, and how each person's campaign runs. Open someone to change their details, their opt-out inbox or how often they're checked."
      actions={
        <Button variant="outline" onClick={() => wizard.open()}>
          <Wand2 aria-hidden /> Setup guide
        </Button>
      }
    >
      <section aria-labelledby="people-heading" className="flex flex-col gap-3">
        <h2 id="people-heading" className="text-lg font-semibold">
          People
        </h2>
        {!people.data ? (
          <Loading error={people.error} />
        ) : people.data.length === 0 ? (
          <p className="text-muted-foreground">Nobody yet. Add the first person below.</p>
        ) : (
          <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {people.data.map((p) => (
              <li key={p.id}>
                <PersonTile
                  p={p}
                  home={
                    (p.abroad && jurisdictions.data?.find((j) => j.code === p.jurisdiction)?.name) || p.jurisdiction
                  }
                  card={cards.data?.find((c) => c.id === p.id)}
                />
              </li>
            ))}
          </ul>
        )}
      </section>

      <Card id="add" className="scroll-mt-8">
        <CardHeader>
          <CardTitle>Add someone</CardTitle>
          <CardDescription>
            Searching starts on the next check. Their details are encrypted on this computer.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {jurisdictions.data ? (
            <AddPerson
              jurisdictions={jurisdictions.data}
              onAdded={(p) => navigate({ to: "/people/$personId", params: { personId: p.id } })}
            />
          ) : (
            <Loading error={jurisdictions.error} />
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Campaign settings for everyone</CardTitle>
          <CardDescription>
            How often to check, for the whole household. More frequent checks find things sooner and use more tokens.
            Each person can have their own on their page.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {settings.data ? (
            splitSettings(settings.data).schedule.map((s) => <SettingRow key={s.key} s={s} />)
          ) : (
            <Loading error={settings.error} />
          )}
        </CardContent>
      </Card>
    </Page>
  );
}
