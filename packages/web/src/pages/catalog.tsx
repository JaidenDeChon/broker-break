import { useNavigate, useSearch } from "@tanstack/react-router";
import { Bot, Copy, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { parse, stringify } from "yaml";
import { CoverageCard } from "../components/coverage";
import { Loading, Page } from "../components/page";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Checkbox, FormError, Input, Label, Select, Textarea, useFieldError } from "../components/ui/form";
import { Segmented } from "../components/ui/segmented";
import { Sheet } from "../components/ui/sheet";
import { Table, Td, Th } from "../components/ui/table";
import {
  api,
  type Catalog,
  type CatalogChoices,
  type CatalogEntry,
  type CatalogSite,
  useApi,
  useChange,
} from "../lib/api";
import { humanize, methodLabel } from "../lib/utils";

/**
 * The broker catalog: the sites agents search and opt out of. Shipped entries
 * come with each update; a person's edits and their own sites are kept on
 * this install. Sites a search or the new-broker watch found outside the
 * catalog can be drafted by an agent or written here.
 */

export type CatalogSearch = { site?: string; add?: string };

// An entry as the form edits it: the catalog's YAML shape, loosely typed.
// biome-ignore lint/suspicious/noExplicitAny: the shape is checked by the server's schema on save
type Entry = Record<string, any>;

const SOURCE_LABEL: Record<CatalogSite["source"], string> = {
  shipped: "Shipped",
  edited: "Edited",
  local: "Added here",
  outside: "Not in the catalog",
};

const DRAFT_STATUS: Record<string, string> = {
  requested: "An agent will draft it on the next run",
  pending: "A draft is waiting for your answer",
  rejected: "You chose to handle it by hand",
};

/** Sets a dotted path in a copy of the entry; an empty value removes the key. */
function setIn(entry: Entry, path: string, value: unknown): Entry {
  const out = structuredClone(entry);
  const keys = path.split(".");
  let at = out;
  for (const k of keys.slice(0, -1)) {
    at[k] = at[k] && typeof at[k] === "object" ? at[k] : {};
    at = at[k];
  }
  const last = keys.at(-1)!;
  if (value === "" || value === undefined || (Array.isArray(value) && !value.length && last !== "needs")) {
    delete at[last];
  } else at[last] = value;
  return out;
}

/** Words for the values whose names read oddly as they are. */
const WORDS: Record<string, string> = {
  dob: "Date of birth",
  listing_url: "Listing's address",
  optout_email: "Opt-out email",
};
const words = (v: string) => WORDS[v] ?? humanize(v);

const toggle = (list: string[] | undefined, item: string, on: boolean) =>
  on ? [...new Set([...(list ?? []), item])] : (list ?? []).filter((x) => x !== item);

function CheckGroup({
  legend,
  items,
  value,
  onChange,
}: {
  legend: string;
  items: readonly string[];
  value: string[] | undefined;
  onChange: (v: string[]) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-1">
      <legend className="text-sm font-medium">{legend}</legend>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {items.map((i) => (
          <Label key={i} className="flex items-center gap-2 font-normal">
            <Checkbox
              checked={value?.includes(i) ?? false}
              onChange={(e) => onChange(toggle(value, i, e.target.checked))}
            />
            {words(i)}
          </Label>
        ))}
      </div>
    </fieldset>
  );
}

function Field({
  label,
  help,
  children,
}: {
  label: string;
  help?: string;
  children: (id: string, helpId?: string) => React.ReactNode;
}) {
  const id = useId();
  const helpId = useId();
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{label}</Label>
      {children(id, help ? helpId : undefined)}
      {help ? (
        <p id={helpId} className="text-xs text-muted-foreground">
          {help}
        </p>
      ) : null}
    </div>
  );
}

type Site = { slug: string; name: string; method: string; source: string };

/** The usual fields as a form. Steps, covers, states and match hints stay as they are (edit them as YAML). */
function EntryForm({
  entry,
  set,
  choices,
  sites,
  isNew,
  invalid,
}: {
  entry: Entry;
  set: (path: string, value: unknown) => void;
  choices: CatalogChoices;
  sites: Site[];
  isNew: boolean;
  invalid: ReturnType<typeof useFieldError>["invalid"];
}) {
  const o = entry.opt_out ?? {};
  const source = entry.sources?.[0] ?? {};
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name">
          {(id) => (
            <Input
              id={id}
              {...invalid("name")}
              value={entry.name ?? ""}
              onChange={(e) => set("name", e.target.value)}
            />
          )}
        </Field>
        <Field label="Domain" help={isNew ? "Like example.com." : "A site's domain doesn't change."}>
          {(id, help) => (
            <Input
              id={id}
              {...invalid("domain", help)}
              value={entry.domain ?? ""}
              readOnly={!isNew}
              onChange={(e) => set("domain", e.target.value)}
            />
          )}
        </Field>
        <Field label="Kind of site">
          {(id) => (
            <Select id={id} value={entry.category} onChange={(e) => set("category", e.target.value)}>
              {choices.categories.map((c) => (
                <option key={c} value={c}>
                  {humanize(c)}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Priority" help="1 is done first; 3 is the long tail.">
          {(id, help) => (
            <Select
              id={id}
              aria-describedby={help}
              value={entry.tier}
              onChange={(e) => set("tier", Number(e.target.value))}
            >
              {[1, 2, 3].map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </Select>
          )}
        </Field>
      </div>

      <fieldset className="flex flex-col gap-3 rounded-lg border p-3">
        <legend className="px-1 text-sm font-semibold">Searching</legend>
        <Label className="flex items-center gap-2 font-normal">
          <Checkbox
            checked={Boolean(entry.search)}
            onChange={(e) =>
              set("search", e.target.checked ? { url: `https://${entry.domain ?? ""}/`, by: ["name"] } : undefined)
            }
          />
          Agents search this site for each person
        </Label>
        {entry.search ? (
          <>
            <Field
              label="Search page"
              help={`The results page, with placeholders where values go: ${choices.placeholders.map((p) => `{${p}}`).join(", ")}. The home page works too; agents use its search box.`}
            >
              {(id, help) => (
                <Input
                  id={id}
                  {...invalid("search.url", help)}
                  value={entry.search.url ?? ""}
                  onChange={(e) => set("search.url", e.target.value)}
                  spellCheck={false}
                />
              )}
            </Field>
            <CheckGroup
              legend="Search by"
              items={choices.searchBy}
              value={entry.search.by}
              onChange={(v) => set("search.by", v)}
            />
            <Label className="flex items-center gap-2 font-normal">
              <Checkbox
                checked={entry.search.requires_account ?? false}
                onChange={(e) => set("search.requires_account", e.target.checked || undefined)}
              />
              Needs an account to search (a person collects the listings)
            </Label>
          </>
        ) : null}
      </fieldset>

      <fieldset className="flex flex-col gap-3 rounded-lg border p-3">
        <legend className="px-1 text-sm font-semibold">Opting out</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="How">
            {(id) => (
              <Select id={id} value={o.method} onChange={(e) => set("opt_out.method", e.target.value)}>
                {choices.methods.map((m) => (
                  <option key={m} value={m}>
                    {methodLabel(m)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          {o.method === "parent" ? (
            <Field
              label="Parent site"
              help="The site whose one opt-out also removes listings here. Agents file it there instead."
            >
              {(id, help) => (
                <Select
                  id={id}
                  {...invalid("parent", help)}
                  value={entry.parent ?? ""}
                  onChange={(e) => set("parent", e.target.value || undefined)}
                >
                  <option value="">Choose a site</option>
                  {sites
                    // A parent needs an opt-out of its own, in the catalog.
                    .filter((x) => x.slug !== entry.slug && x.method !== "parent" && x.source !== "outside")
                    .map((x) => (
                      <option key={x.slug} value={x.slug}>
                        {x.name}
                      </option>
                    ))}
                </Select>
              )}
            </Field>
          ) : null}
          <Field label="Opt-out page">
            {(id) => (
              <Input
                id={id}
                {...invalid("opt_out.url")}
                value={o.url ?? ""}
                onChange={(e) => set("opt_out.url", e.target.value)}
                spellCheck={false}
              />
            )}
          </Field>
          <Field label="Opt-out email address">
            {(id) => (
              <Input
                id={id}
                {...invalid("opt_out.email")}
                value={o.email ?? ""}
                onChange={(e) => set("opt_out.email", e.target.value)}
              />
            )}
          </Field>
          <Field label="Opt-out phone number">
            {(id) => <Input id={id} value={o.phone ?? ""} onChange={(e) => set("opt_out.phone", e.target.value)} />}
          </Field>
        </div>
        <CheckGroup
          legend="What the form asks for (only these are handed to the agent)"
          items={choices.needs}
          value={o.needs}
          onChange={(v) => set("opt_out.needs", v)}
        />
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {(
            [
              ["needs_email_confirm", "Emails a link to confirm"],
              ["needs_id", "Asks for a photo ID"],
              ["one_per_email", "One opt-out per email address"],
              ["captcha", "Has a CAPTCHA"],
            ] as const
          ).map(([k, label]) => (
            <Label key={k} className="flex items-center gap-2 font-normal">
              <Checkbox checked={o[k] ?? false} onChange={(e) => set(`opt_out.${k}`, e.target.checked || undefined)} />
              {label}
            </Label>
          ))}
        </div>
        <Label className="flex items-center gap-2 font-normal">
          <Checkbox
            checked={o.honors === "privacy_law_states"}
            onChange={(e) => set("opt_out.honors", e.target.checked ? "privacy_law_states" : undefined)}
          />
          Only honors people in states with a privacy law
        </Label>
      </fieldset>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Check again every (days)" help="1 to 90.">
          {(id, help) => (
            <Input
              id={id}
              type="number"
              min={1}
              max={90}
              {...invalid("recheck_days", help)}
              value={entry.recheck_days ?? ""}
              onChange={(e) => set("recheck_days", e.target.value === "" ? "" : Number(e.target.value))}
            />
          )}
        </Field>
        <Field label="Usually removed within (days)">
          {(id) => (
            <Input
              id={id}
              type="number"
              min={1}
              value={entry.turnaround_days ?? ""}
              onChange={(e) => set("turnaround_days", e.target.value === "" ? "" : Number(e.target.value))}
            />
          )}
        </Field>
        <Field label="Where this came from" help="A page that shows how the opt-out works.">
          {(id, help) => (
            <Input
              id={id}
              {...invalid("sources", help)}
              value={source.url ?? ""}
              onChange={(e) =>
                set("sources", [
                  { title: source.title || "Source", url: e.target.value },
                  ...(entry.sources ?? []).slice(1),
                ])
              }
              spellCheck={false}
            />
          )}
        </Field>
        <Field label="Source title">
          {(id) => (
            <Input
              id={id}
              value={source.title ?? ""}
              onChange={(e) =>
                set("sources", [{ ...source, title: e.target.value }, ...(entry.sources ?? []).slice(1)])
              }
            />
          )}
        </Field>
      </div>
      <Field label="Notes for agents and people">
        {(id) => <Textarea id={id} value={entry.notes ?? ""} onChange={(e) => set("notes", e.target.value)} />}
      </Field>
      {o.steps?.length ? (
        <p className="text-sm text-muted-foreground">
          This entry has {o.steps.length} step{o.steps.length === 1 ? "" : "s"} for agents. They're kept as they are;
          edit them under YAML.
        </p>
      ) : null}
    </div>
  );
}

/** Edits one site's entry, or a new one. The form and the YAML are two views of the same entry. */
function EntryEditor({
  loaded,
  choices,
  sites,
  onDone,
}: {
  loaded: CatalogEntry;
  choices: CatalogChoices;
  sites: Site[];
  onDone: () => void;
}) {
  const [entry, setEntry] = useState<Entry>(loaded.entry as Entry);
  const [view, setView] = useState<"form" | "yaml">("form");
  const [yaml, setYaml] = useState(loaded.yaml);
  const [yamlError, setYamlError] = useState<string | null>(null);
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const slug = loaded.slug;
  const isNew = !slug;

  const save = useChange((body: { entry: Entry }) =>
    isNew ? api("/catalog", { method: "POST", body }) : api(`/catalog/${slug}`, { method: "PUT", body }),
  );
  const reset = useChange(() => api(`/catalog/${slug}/reset`, { method: "POST" }));
  const remove = useChange(() => api(`/catalog/${slug}`, { method: "DELETE" }));
  const draft = useChange(() =>
    slug
      ? api(`/catalog/${slug}/draft`, { method: "POST" })
      : api("/catalog/drafts", { method: "POST", body: { domain: entry.domain } }),
  );
  const { errorId, invalid } = useFieldError(save.error);

  /** The entry as it stands, from whichever view is open; null while the YAML doesn't parse. */
  const current = (): Entry | null => {
    if (view === "form") return entry;
    try {
      const parsed = parse(yaml);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("The YAML needs the entry's fields, like name: and domain:.");
      }
      setYamlError(null);
      return parsed;
    } catch (e) {
      setYamlError((e as Error).message.split("\n")[0]!);
      return null;
    }
  };
  const switchTo = (next: "form" | "yaml") => {
    if (next === view) return;
    if (next === "yaml") {
      setYaml(stringify(entry));
      setView("yaml");
      return;
    }
    const parsed = current();
    if (parsed) {
      setEntry(parsed);
      setView("form");
    }
  };
  const after = (p: Promise<unknown>) => p.then(onDone, () => {});

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        const body = current();
        if (body) after(save.mutateAsync({ entry: body }));
      }}
    >
      {loaded.source === "edited" && loaded.shippedChanged ? (
        <p role="status" className="rounded-md border border-amber-500/50 bg-amber-500/10 p-2 text-sm">
          The shipped entry changed since you edited it. Your version is still the one used; reset it to take the
          shipped one.
        </p>
      ) : null}
      {loaded.source === "outside" ? (
        <div className="flex flex-col gap-2 rounded-md border bg-muted/40 p-3 text-sm">
          <p>
            {loaded.draftStatus === "pending"
              ? "This is an agent's draft, waiting for your answer. Saving it here uses it, with your changes."
              : "Not in the catalog yet. Fill this in and save to add it, or have an agent read the site's opt-out and draft it for you to check."}
          </p>
          {loaded.draftStatus !== "pending" ? (
            <div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={draft.isPending || loaded.draftStatus === "requested"}
                onClick={() => after(draft.mutateAsync(undefined))}
              >
                <Bot aria-hidden />{" "}
                {loaded.draftStatus === "requested" ? "Draft requested" : "Ask an agent to draft it"}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      <Segmented
        label="Edit as"
        options={[
          { id: "form", label: "Form" },
          { id: "yaml", label: "YAML" },
        ]}
        value={view}
        onChange={switchTo}
      />
      {view === "form" ? (
        <EntryForm
          entry={entry}
          set={(path, v) => setEntry((e) => setIn(e, path, v))}
          choices={choices}
          sites={sites}
          isNew={isNew}
          invalid={invalid}
        />
      ) : (
        <div className="flex flex-col gap-1">
          <Label htmlFor="entry-yaml">The entry, the same as a file in brokers/</Label>
          <Textarea
            id="entry-yaml"
            className="min-h-96 font-mono text-xs"
            value={yaml}
            onChange={(e) => setYaml(e.target.value)}
            spellCheck={false}
          />
          {yamlError ? (
            <p role="alert" className="text-sm text-destructive">
              {yamlError}
            </p>
          ) : null}
        </div>
      )}
      <FormError id={errorId} error={save.error ?? reset.error ?? remove.error ?? draft.error} />
      <div className="flex flex-wrap gap-2 border-t pt-4">
        <Button type="submit" disabled={save.isPending}>
          {isNew || loaded.source === "outside" ? "Add to the catalog" : "Save"}
        </Button>
        {isNew ? (
          <Button
            type="button"
            variant="outline"
            disabled={draft.isPending || !entry.domain}
            onClick={() => after(draft.mutateAsync(undefined))}
          >
            <Bot aria-hidden /> Ask an agent to draft it instead
          </Button>
        ) : null}
        {loaded.source === "edited" ? (
          <Button
            type="button"
            variant="outline"
            disabled={reset.isPending}
            onClick={() => after(reset.mutateAsync(undefined))}
          >
            <RotateCcw aria-hidden /> Use the shipped entry
          </Button>
        ) : null}
        {loaded.source === "edited" || loaded.source === "local" ? (
          <Button
            type="button"
            variant="ghost"
            onClick={() =>
              api<{ yaml: string }>(`/catalog/${slug}/yaml`)
                .then((r) => navigator.clipboard.writeText(r.yaml))
                .then(
                  () => setCopied("yes"),
                  () => setCopied("failed"),
                )
            }
          >
            <Copy aria-hidden />{" "}
            {copied === "yes"
              ? "Copied"
              : copied === "failed"
                ? "Couldn't copy; use the YAML view"
                : "Copy YAML to share"}
          </Button>
        ) : null}
        {loaded.source === "local" ? (
          <Button
            type="button"
            variant="ghost"
            className="ml-auto text-destructive"
            disabled={remove.isPending}
            onClick={() => (confirmRemove ? after(remove.mutateAsync(undefined)) : setConfirmRemove(true))}
          >
            <Trash2 aria-hidden /> {confirmRemove ? "Remove it for good" : "Remove"}
          </Button>
        ) : null}
      </div>
    </form>
  );
}

/** Loads a site's entry (or a starter for a new domain) into the editor. */
function EditorSheet({
  search,
  choices,
  sites,
  onClose,
}: {
  search: CatalogSearch;
  choices: CatalogChoices;
  sites: Site[];
  onClose: () => void;
}) {
  const [domain, setDomain] = useState(search.add && search.add !== "1" ? search.add : "");
  const [asked, setAsked] = useState(search.add && search.add !== "1" ? search.add : "");
  const path = search.site
    ? `/catalog/${encodeURIComponent(search.site)}`
    : asked
      ? `/catalog/new?domain=${encodeURIComponent(asked)}`
      : null;
  const loaded = useApi<CatalogEntry>(path);
  const domainId = useId();
  const open = Boolean(search.site || search.add);
  const title = loaded.data ? (loaded.data.slug ? loaded.data.entry.name : `Add ${loaded.data.domain}`) : "Add a site";
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={String(title ?? "")}
      description={search.site ? undefined : "A site agents should search and opt out of."}
    >
      {!search.site && !loaded.data ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setAsked(domain.trim());
          }}
        >
          <Label htmlFor={domainId}>The site's domain</Label>
          <div className="flex gap-2">
            <Input
              id={domainId}
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="example.com"
              autoFocus
            />
            <Button type="submit" disabled={!domain.trim()}>
              Continue
            </Button>
          </div>
          <FormError error={loaded.error} />
        </form>
      ) : loaded.data ? (
        <EntryEditor key={path} loaded={loaded.data} choices={choices} sites={sites} onDone={onClose} />
      ) : (
        <Loading error={loaded.error} />
      )}
    </Sheet>
  );
}

export function CatalogPage() {
  const catalog = useApi<Catalog>("/catalog");
  const search = useSearch({ strict: false }) as CatalogSearch;
  const navigate = useNavigate();
  const [filter, setFilter] = useState("");
  const draft = useChange((slug: string) => api(`/catalog/${slug}/draft`, { method: "POST" }));
  const open = (s: CatalogSearch) => navigate({ to: "/catalog", search: s });

  const sites = catalog.data?.sites ?? [];
  const inCatalog = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return sites.filter((s) => s.source !== "outside" && (!q || `${s.name} ${s.domain}`.toLowerCase().includes(q)));
  }, [sites, filter]);
  const outside = sites.filter((s) => s.source === "outside");

  return (
    <Page
      title="Broker catalog"
      intro="The sites agents search and opt out of. Shipped sites come with each update. Your changes, and the sites you add here, are kept on this install and stay through updates."
      actions={
        <Button onClick={() => open({ add: "1" })}>
          <Plus aria-hidden /> Add a site
        </Button>
      }
    >
      {!catalog.data ? (
        <Loading error={catalog.error} />
      ) : (
        <>
          <CoverageCard />
          {outside.length ? (
            <Card>
              <CardHeader>
                <CardTitle>Not in the catalog yet</CardTitle>
                <CardDescription>
                  Sites a web search or the new-broker watch found. Agents don't work on them until they're added.
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-2">
                <Table>
                  <thead>
                    <tr>
                      <Th>Site</Th>
                      <Th>Status</Th>
                      <Th>
                        <span className="sr-only">Actions</span>
                      </Th>
                    </tr>
                  </thead>
                  <tbody>
                    {outside.map((s) => (
                      <tr key={s.slug}>
                        <Td>
                          <span className="font-medium">{s.name}</span>
                          {s.name !== s.domain ? <span className="ml-2 text-muted-foreground">{s.domain}</span> : null}
                        </Td>
                        <Td className="text-muted-foreground">
                          {(s.draftStatus && DRAFT_STATUS[s.draftStatus]) ?? "Handled by hand"}
                        </Td>
                        <Td className="flex flex-wrap justify-end gap-2">
                          {s.draftStatus !== "pending" && s.draftStatus !== "requested" ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={draft.isPending}
                              onClick={() => draft.mutate(s.slug)}
                            >
                              <Bot aria-hidden /> Ask an agent to draft it
                            </Button>
                          ) : null}
                          <Button
                            size="sm"
                            variant={s.draftStatus === "pending" ? "default" : "ghost"}
                            onClick={() => open({ site: s.slug })}
                          >
                            {s.draftStatus === "pending" ? "Review the draft" : "Write it myself"}
                          </Button>
                        </Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
                <FormError error={draft.error} />
              </CardContent>
            </Card>
          ) : null}

          <Card>
            <CardHeader>
              <CardTitle>In the catalog</CardTitle>
              <CardDescription>
                {inCatalog.length} sites. Edit any of them; a shipped one stays as you left it until you reset it.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <Input
                aria-label="Find a site"
                placeholder="Find a site"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                className="max-w-xs"
              />
              <Table>
                <thead>
                  <tr>
                    <Th>Site</Th>
                    <Th>Kind</Th>
                    <Th>Opt-out</Th>
                    <Th>Entry</Th>
                    <Th>
                      <span className="sr-only">Edit</span>
                    </Th>
                  </tr>
                </thead>
                <tbody>
                  {inCatalog.map((s) => (
                    <tr key={s.slug}>
                      <Td>
                        <span className="font-medium">{s.name}</span>
                        <span className="ml-2 text-muted-foreground">{s.domain}</span>
                      </Td>
                      <Td>{humanize(s.category)}</Td>
                      <Td>
                        {methodLabel(s.method)}
                        {s.searchable ? null : (
                          <span className="ml-1 text-xs text-muted-foreground">(not searched)</span>
                        )}
                      </Td>
                      <Td>
                        <Badge>{SOURCE_LABEL[s.source]}</Badge>
                        {s.shippedChanged ? (
                          <Badge className="ml-1 border-amber-500/60">Shipped one changed</Badge>
                        ) : null}
                      </Td>
                      <Td className="text-right">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => open({ site: s.slug })}
                          aria-label={`Edit ${s.name}`}
                        >
                          Edit
                        </Button>
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </CardContent>
          </Card>
          <EditorSheet
            key={`${search.site ?? ""}|${search.add ?? ""}`}
            search={search}
            choices={catalog.data.choices}
            sites={catalog.data.sites}
            onClose={() => open({})}
          />
        </>
      )}
    </Page>
  );
}
