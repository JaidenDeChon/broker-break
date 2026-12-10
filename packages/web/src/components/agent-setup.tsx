import { Bot, Cloud, Download, ExternalLink, HardDrive, PlugZap } from "lucide-react";
import { type FormEvent, useEffect, useId, useState } from "react";
import {
  type AgentInfo,
  type AgentProvider,
  type AgentTest,
  api,
  type SavedAgent,
  useApi,
  useChange,
} from "../lib/api";
import { cn } from "../lib/utils";
import { Loading } from "./page";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card";
import { CopyButton } from "./ui/copy-button";
import { FormError, Input, Label, SecretInput, useFieldError } from "./ui/form";

type Provider = AgentProvider;

/** Where a provider's model runs, as a short badge. */
function Where({ p }: { p: Provider }) {
  const [Icon, text] = {
    local: [HardDrive, "On your computer"] as const,
    either: [PlugZap, "Cloud or your own server"] as const,
    agent: [Bot, "Depends on your agent"] as const,
    cloud: [Cloud, `Cloud: ${p.sees}`] as const,
  }[p.where];
  return (
    <Badge className={cn("whitespace-normal", p.where === "local" && "border-lane-removed text-lane-removed")}>
      <Icon aria-hidden className="size-3" /> {text}
    </Badge>
  );
}

function ProviderPicker({
  providers,
  value,
  onChange,
}: {
  providers: readonly Provider[];
  value: string;
  onChange: (id: string) => void;
}) {
  const uid = useId();
  return (
    <fieldset className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
      <legend className="sr-only">AI provider</legend>
      {providers.map((p) => (
        <label
          key={p.id}
          className={cn(
            "flex cursor-pointer items-start gap-2 rounded-xl border bg-card p-3 shadow-xs transition-shadow hover:shadow-sm",
            value === p.id && "outline-2 outline-ring",
          )}
        >
          <input
            type="radio"
            name={`${uid}agent-provider`}
            value={p.id}
            checked={value === p.id}
            onChange={() => onChange(p.id)}
            className="mt-1 accent-primary"
          />
          <span className="flex min-w-0 flex-col gap-1">
            <span className="font-medium">{p.name}</span>
            <span className="text-sm text-muted-foreground">{p.blurb}</span>
            <span>
              <Where p={p} />
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

type ExternalAgent = {
  mcpServers: Record<string, { command: string; args: string[] }>;
  allowTools: Record<string, readonly string[]>;
  codex: string[];
  prompt: string;
  composeFile: string | null;
};

/** A file the browser saves, made from text on the page. */
const downloadHref = (text: string, type: string) => `data:${type};charset=utf-8,${encodeURIComponent(text)}`;

/** What to give an agent the person starts themselves: settings, instructions and a first message. */
function ExternalSteps() {
  const info = useApi<ExternalAgent>("/agent/external");
  if (!info.data) return <Loading error={info.error} />;
  const { mcpServers, allowTools, codex, prompt, composeFile } = info.data;
  const json = `${JSON.stringify({ mcpServers }, null, 2)}\n`;
  return (
    <ol className="flex list-decimal flex-col gap-4 pl-5 text-sm">
      <li className="flex flex-col gap-2">
        <span>
          <span className="font-medium">Add Broker Break's tools to your agent.</span> In its settings, find MCP servers
          (Claude Desktop: Settings &gt; Developer &gt; Edit Config; Cursor: Settings &gt; MCP; Gemini CLI:
          settings.json) and paste these in, or download them as a file.
        </span>
        <pre className="max-h-64 overflow-auto rounded-lg border bg-muted/60 p-3 font-mono text-xs">{json}</pre>
        <span className="flex flex-wrap gap-2">
          <CopyButton text={json} />
          <Button asChild size="sm" variant="outline">
            <a href={downloadHref(json, "application/json")} download="broker-break-mcp.json">
              <Download aria-hidden /> Download
            </a>
          </Button>
        </span>
        {composeFile ? null : (
          <span className="text-muted-foreground">
            Start your agent from the Broker Break folder, or set up the helper under Settings &gt; Updates and these
            settings will name the folder, so it works from anywhere.
          </span>
        )}
        <details>
          <summary className="cursor-pointer text-muted-foreground">Using Codex?</summary>
          <p className="mt-2">Codex adds them with these lines in a terminal instead:</p>
          <pre className="mt-2 overflow-x-auto rounded-lg border bg-muted/60 p-3 font-mono text-xs">
            {codex.join("\n")}
          </pre>
          <span className="mt-2 flex">
            <CopyButton text={codex.join("\n")} />
          </span>
        </details>
      </li>
      <li className="flex flex-col gap-2">
        <span>
          <span className="font-medium">Give it the instructions.</span> Download this file and add it as your agent's
          instructions (or attach it to the chat).
        </span>
        <Button asChild size="sm" variant="outline" className="self-start">
          <a href="/api/agent/external/instructions" download>
            <Download aria-hidden /> broker-break-agent.md
          </a>
        </Button>
      </li>
      <li className="flex flex-col gap-2">
        <span>
          <span className="font-medium">Ask it to start.</span> Send it this message whenever you want it to work
          through what's due.
        </span>
        <p className="whitespace-pre-wrap rounded-lg border bg-muted/60 p-3">{prompt}</p>
        <span className="flex">
          <CopyButton text={prompt} />
        </span>
      </li>
      <li className="flex flex-col gap-2">
        <span className="font-medium">Keep it to these tools.</span>
        <span>
          Broker Break can't limit an agent it doesn't start. Turn off its shell, file and web tools (or run it in a
          folder with nothing else in it), and allow only these. A page the agent reads could try to talk it into other
          things.
        </span>
        <dl className="flex flex-col gap-2 rounded-lg border bg-muted/60 p-3 text-xs">
          {Object.entries(allowTools).map(([server, tools]) => (
            <div key={server}>
              <dt className="font-medium">{server}</dt>
              <dd className="font-mono">{tools.join(", ")}</dd>
            </div>
          ))}
        </dl>
      </li>
    </ol>
  );
}

/** Setups saved before: switch to one (with its own key) or forget it. */
function SavedAgents({ saved }: { saved: readonly SavedAgent[] }) {
  const uid = useId();
  const use = useChange((id: string) => api(`/agent/saved/${id}/use`, { method: "POST" }));
  const forget = useChange((id: string) => api(`/agent/saved/${id}`, { method: "DELETE" }));
  if (saved.length < 2 && saved.every((a) => a.inUse)) return null;
  return (
    <section aria-labelledby={`${uid}saved-agents`} className="flex flex-col gap-2">
      <h3 id={`${uid}saved-agents`} className="text-sm font-medium">
        Saved setups
      </h3>
      <ul className="flex flex-col divide-y rounded-lg border">
        {saved.map((a) => (
          <li key={a.id} className="flex flex-wrap items-center gap-2 p-2.5 text-sm">
            <span className="font-medium">{a.name}</span>
            {a.model ? <span className="text-muted-foreground">{a.model}</span> : null}
            {a.baseUrl ? <span className="font-mono text-xs text-muted-foreground">{a.baseUrl}</span> : null}
            {a.hasKey ? <Badge>Key saved</Badge> : null}
            <span className="ml-auto flex gap-2">
              {a.inUse ? (
                <Badge className="border-lane-removed text-lane-removed">In use</Badge>
              ) : (
                <>
                  <Button size="sm" variant="outline" disabled={use.isPending} onClick={() => use.mutate(a.id)}>
                    Use this
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Forget ${a.name}${a.model ? ` ${a.model}` : ""}`}
                    disabled={forget.isPending}
                    onClick={() => forget.mutate(a.id)}
                  >
                    Forget
                  </Button>
                </>
              )}
            </span>
          </li>
        ))}
      </ul>
      <FormError error={use.error ?? forget.error} />
    </section>
  );
}

/** Which AI the agent uses. `bare` leaves off the card, for the setup wizard. */
export function AgentSetup({ bare = false }: { bare?: boolean }) {
  const uid = useId();
  const info = useApi<AgentInfo>("/agent");
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [keyVersion, setKeyVersion] = useState(0);
  const current = info.data?.current;
  const providers: readonly Provider[] = info.data?.providers ?? [];
  const p = providers.find((x) => x.id === provider) ?? providers[0];

  // Picking a provider starts from what's saved for it, or from empty fields: one provider's
  // model or address never carries over to another.
  const pick = (id: string) => {
    const saved = id === current?.provider;
    setProvider(id);
    setModel(saved ? (current?.model ?? "") : "");
    setBaseUrl(saved ? (current?.baseUrl ?? "") : "");
    setApiKey("");
    setKeyVersion((v) => v + 1);
  };
  // Start from what's saved, and again when that changes (a save, or a switch), but not when
  // only its status does, so an unsaved form survives toggling a setting elsewhere.
  const savedSetup = current ? [current.provider, current.model ?? "", current.baseUrl ?? ""].join("|") : "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: pick only reads current, which savedSetup stands for
  useEffect(() => {
    if (current) pick(current.provider);
  }, [savedSetup]);

  const save = useChange(() =>
    api("/agent", {
      method: "PUT",
      body: {
        provider,
        model: model || undefined,
        baseUrl: p?.takesUrl ? baseUrl || undefined : undefined,
        apiKey: apiKey || undefined,
      },
    }),
  );
  const test = useChange(() => api<AgentTest>("/agent/test", { method: "POST" }));
  const { errorId, invalid } = useFieldError(save.error);

  if (!info.data || !current || !p) return <Loading error={info.error} />;
  const sameAsSaved = provider === current.provider && (baseUrl || "") === (current.baseUrl ?? "");
  // A provider and address saved before gets its key back when picked again.
  const keyOnFile =
    (sameAsSaved && current.hasKey) ||
    info.data.saved.some((a) => a.provider === provider && (a.baseUrl ?? "") === (baseUrl || "") && a.hasKey);
  const changed = !sameAsSaved || model !== (current.model ?? "") || apiKey !== "";
  const submit = (e: FormEvent) => {
    e.preventDefault();
    test.reset();
    // The key field empties once it's saved (the rest of the form follows what's saved).
    save.mutate(undefined, {
      onSuccess: () => {
        setApiKey("");
        setKeyVersion((v) => v + 1);
      },
    });
  };

  const description =
    "Broker Break works with any AI: Claude, ChatGPT, Gemini, OpenRouter, a model on your own computer, any OpenAI-compatible API, or an agent you run yourself. Whichever you pick gets the same two tools (the job list and a private browser) and the same limits.";
  const body = (
    <>
      <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 p-3 text-sm">
        <span className="font-medium">Now:</span>
        <span>
          {current.name}
          {current.model ? ` · ${current.model}` : ""}
        </span>
        {current.problem ? (
          <Badge className="border-destructive text-destructive">Not ready</Badge>
        ) : (
          <Badge className="border-lane-removed text-lane-removed">Ready</Badge>
        )}
        <span className="basis-full text-muted-foreground">Sees job details: {current.sees}</span>
        {current.problem ? <span className="basis-full text-destructive">{current.problem}</span> : null}
      </div>

      <SavedAgents saved={info.data.saved} />

      <form onSubmit={submit} className="flex flex-col gap-4">
        <ProviderPicker providers={providers} value={provider} onChange={pick} />

        {p.engine === "external" ? (
          <ExternalSteps />
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${uid}agent-model`}>Model{p.modelRequired ? "" : " (optional)"}</Label>
              <Input
                id={`${uid}agent-model`}
                {...invalid("model")}
                value={model}
                placeholder={p.modelHint}
                required={p.modelRequired}
                onChange={(e) => setModel(e.target.value.trim())}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
            {!p.takesUrl ? null : (
              <div className="flex flex-col gap-1">
                <Label htmlFor={`${uid}agent-url`}>API address</Label>
                <Input
                  id={`${uid}agent-url`}
                  {...invalid("baseUrl")}
                  value={baseUrl}
                  placeholder={p.baseUrlHint}
                  required
                  onChange={(e) => setBaseUrl(e.target.value.trim())}
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>
            )}
            {p.key === "none" ? null : (
              <div className="flex flex-col gap-1 sm:col-span-2">
                <Label htmlFor={`${uid}agent-key`}>
                  {p.id === "claude" ? "Token or API key" : "API key"}
                  {p.key === "optional" ? " (optional)" : ""}
                </Label>
                <SecretInput
                  // A new one after a save or a switch, so a saved key shows as dots again.
                  key={keyVersion}
                  id={`${uid}agent-key`}
                  saved={keyOnFile}
                  value={apiKey}
                  onValueChange={(v) => setApiKey(v.trim())}
                  placeholder={p.keyHint ?? "API key"}
                  describedBy={`${uid}agent-key-help`}
                  {...invalid("apiKey", `${uid}agent-key-help`)}
                />
                <span id={`${uid}agent-key-help`} className="text-xs text-muted-foreground">
                  Stored encrypted with your other data, and never shown again.
                  {!sameAsSaved && current.keySaved
                    ? " The old provider's key stays with its saved setup, below, until you forget it."
                    : ""}
                  {p.docs ? (
                    <>
                      {" "}
                      <a href={p.docs} target="_blank" rel="noreferrer" className="text-primary underline">
                        Get one <ExternalLink aria-hidden className="inline size-3" />
                      </a>
                    </>
                  ) : null}
                </span>
              </div>
            )}
          </div>
        )}

        <p className="text-sm">
          <span className="font-medium">Who sees what:</span> {provider === current.provider ? current.sees : p.sees}.
          {p.where === "cloud"
            ? " It sees the details each job needs (for example a name and city) and the pages the agent reads, under your account's terms."
            : ""}{" "}
          Your saved data, the key file and the browser stay on this computer whatever you pick.
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" disabled={save.isPending || !changed}>
            Save
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={test.isPending || changed}
            onClick={() => test.mutate(undefined)}
            title={changed ? "Save first" : undefined}
          >
            Test connection
          </Button>
          <span className="text-sm" aria-live="polite">
            {test.isPending ? "Checking..." : test.data ? (test.data.ok ? "✓ " : "✗ ") + test.data.message : null}
          </span>
        </div>
        <FormError id={errorId} error={save.error ?? test.error} />
      </form>
    </>
  );
  if (bare) return <div className="flex flex-col gap-4">{body}</div>;
  return (
    <Card>
      <CardHeader>
        <CardTitle>AI agent</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">{body}</CardContent>
    </Card>
  );
}
