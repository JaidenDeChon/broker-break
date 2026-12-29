import { type FormEvent, useEffect, useId, useState } from "react";
import { type AddressChoice, api, type Person, useApi, useChange } from "../lib/api";
import { Out } from "./integrations";
import { Loading } from "./page";
import { Button } from "./ui/button";
import { FormError, Input, Label, SecretInput, useFieldError } from "./ui/form";

type Mode = AddressChoice["mode"];

const MODES: { id: Mode; title: string; help: string }[] = [
  { id: "same", title: "The same address for every company", help: "The opt-out address above. Works everywhere." },
  {
    id: "plus",
    title: "A tag for each company",
    help: "Like jane.optout+acxiom@example.com. Gmail, Outlook, iCloud, Fastmail and Proton take these.",
  },
  {
    id: "catch_all",
    title: "An address for each company on your own domain",
    help: "Like acxiom@example.com. The domain has to send all its mail to this inbox.",
  },
  {
    id: "simplelogin",
    title: "A SimpleLogin alias for each company",
    help: "Made by SimpleLogin as letters go out, and forwarded to this inbox.",
  },
];

/** Whether each company gets its own address, which shows who passed one on. Asked once. */
export function InboxAddresses({ person }: { person: Person }) {
  const path = `/people/${person.id}/addresses`;
  const choice = useApi<AddressChoice>(path);
  if (!choice.data) return <Loading error={choice.error} />;
  return <AddressForm key={person.id} path={path} saved={choice.data} />;
}

function AddressForm({ path, saved }: { path: string; saved: AddressChoice }) {
  const uid = useId();
  const [mode, setMode] = useState(saved.mode);
  const [domain, setDomain] = useState(saved.domain ?? "");
  const [apiKey, setApiKey] = useState("");
  const [version, setVersion] = useState(0);
  useEffect(() => {
    setMode(saved.mode);
    setDomain(saved.domain ?? "");
  }, [saved.mode, saved.domain]);
  const save = useChange(() =>
    api(path, {
      method: "PUT",
      body: {
        mode,
        ...(mode === "catch_all" ? { domain: domain.trim() } : {}),
        ...(mode === "simplelogin" && apiKey ? { apiKey } : {}),
      },
    }),
  );
  const { errorId, invalid } = useFieldError(save.error);
  const changed =
    mode !== saved.mode || (mode === "catch_all" && domain.trim() !== (saved.domain ?? "")) || apiKey !== "";
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(undefined, {
      onSuccess: () => {
        setApiKey("");
        setVersion((v) => v + 1);
      },
    });
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-medium">The address companies get</legend>
        <p className="mb-1 text-sm text-muted-foreground">
          With one address per company, mail that comes to it from anyone else shows who passed it on.
          {saved.made ? ` ${saved.made} made so far.` : ""}
        </p>
        {MODES.map((m) => (
          <label key={m.id} className="flex cursor-pointer items-start gap-2 text-sm">
            <input
              type="radio"
              name={`${uid}-mode`}
              value={m.id}
              checked={mode === m.id}
              onChange={() => setMode(m.id)}
              className="mt-1 accent-primary"
            />
            <span>
              <span className="font-medium">{m.title}</span>
              <span className="block text-muted-foreground">{m.help}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {mode === "catch_all" ? (
        <div className="flex max-w-sm flex-col gap-1">
          <Label htmlFor={`${uid}-domain`}>Your domain</Label>
          <Input
            id={`${uid}-domain`}
            {...invalid("domain")}
            required
            placeholder="example.com"
            value={domain}
            onChange={(e) => setDomain(e.target.value)}
          />
        </div>
      ) : null}
      {mode === "simplelogin" ? (
        <div className="flex max-w-sm flex-col gap-1">
          <Label htmlFor={`${uid}-key`}>SimpleLogin API key</Label>
          <SecretInput
            key={version}
            id={`${uid}-key`}
            saved={saved.hasKey}
            required={!saved.hasKey}
            value={apiKey}
            onValueChange={setApiKey}
            {...invalid("apiKey")}
          />
          <span className="text-xs text-muted-foreground">
            <Out href="https://app.simplelogin.io/dashboard/api_key">Make one on SimpleLogin's page</Out>
          </span>
        </div>
      ) : null}
      {saved.problem ? (
        <p role="alert" className="text-sm text-destructive">
          The last alias couldn't be made, so that letter used the opt-out address: {saved.problem.message}
        </p>
      ) : null}
      <Button type="submit" size="sm" variant="outline" className="self-start" disabled={save.isPending || !changed}>
        Save
      </Button>
      <FormError id={errorId} error={save.error} />
    </form>
  );
}
