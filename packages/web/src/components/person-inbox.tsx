import { Link } from "@tanstack/react-router";
import { type FormEvent, type ReactNode, useEffect, useId, useState } from "react";
import {
  api,
  type Inbox,
  type InboxSummary,
  type MailPage,
  type Person,
  useApi,
  useChange,
  useReveal,
} from "../lib/api";
import {
  MAIL_PROVIDERS,
  type MailProviderInfo,
  providerName,
  providerOf,
  providerOfAddress,
} from "../lib/mail-providers";
import { cn } from "../lib/utils";
import { InboxAddresses } from "./inbox-addresses";
import { InboxCertificate } from "./inbox-certificate";
import { InboxSignIn } from "./inbox-sign-in";
import { Done, Out } from "./integrations";
import { Button } from "./ui/button";
import { Checkbox, FormError, Input, Label, SecretInput, useFieldError } from "./ui/form";

/**
 * A person's opt-out address and the inbox it lands in. A common provider asks
 * for one thing (an app password, or a sign-in on its own page) and fills in
 * the rest. Used by the setup guide and the person's page.
 */
export function PersonInbox({ person }: { person: Person }) {
  // What's saved fills the forms (reading it is logged). The password never comes back.
  const path = person.hasOptOutEmail || person.hasMailbox ? `/people/${person.id}/inbox` : null;
  const saved = useReveal<Inbox>(path);
  // A reveal isn't refetched on its own. Before anything was saved there's none yet: it loads once there is.
  const refresh = () => {
    if (path) void saved.refetch();
  };
  // Until what's saved has loaded, the forms would save over it with blanks.
  const loading = Boolean(path) && !saved.data;
  const address = saved.data?.optOutEmail ?? "";
  return (
    <div className="flex flex-col gap-6">
      <OptOutAddress person={person} saved={address} loading={loading} onSaved={refresh} />
      <FormError error={saved.error} />
      <InboxConnection
        // Starts over when the inbox was connected, changed or disconnected.
        key={`${saved.data?.mailbox?.host}|${saved.data?.mailbox?.user}|${saved.data?.mailbox?.signedInWith}`}
        person={person}
        address={address}
        saved={saved.data?.mailbox ?? null}
        loading={loading}
        onSaved={refresh}
      />
      {person.hasMailbox && person.hasOptOutEmail ? <InboxAddresses person={person} /> : null}
    </div>
  );
}

function OptOutAddress({
  person,
  saved,
  loading,
  onSaved,
}: {
  person: Person;
  saved: string;
  loading: boolean;
  onSaved: () => void;
}) {
  const uid = useId();
  const [email, setEmail] = useState(saved);
  useEffect(() => setEmail(saved), [saved]);
  const save = useChange(() => api(`/people/${person.id}`, { method: "PATCH", body: { optOutEmail: email.trim() } }));
  const { errorId, invalid } = useFieldError(save.error);
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(undefined, { onSuccess: onSaved });
      }}
    >
      <Label htmlFor={`${uid}-email`} className="flex items-center gap-2">
        Email for opt-outs {person.hasOptOutEmail ? <Done>Set</Done> : null}
      </Label>
      <div className="flex flex-wrap gap-2">
        <Input
          id={`${uid}-email`}
          {...invalid("optOutEmail", `${uid}-help`)}
          type="email"
          required
          className="max-w-sm"
          placeholder="jane.optout@example.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <Button type="submit" variant="outline" disabled={save.isPending || loading || email.trim() === saved}>
          Save
        </Button>
      </div>
      <p id={`${uid}-help`} className="text-xs text-muted-foreground">
        A separate address (an alias works) keeps their real one off broker sites.
      </p>
      <FormError id={errorId} error={save.error} />
    </form>
  );
}

/* The inbox ------------------------------------------------------------------- */

const OTHER = "other";

function InboxConnection({
  person,
  address,
  saved,
  loading,
  onSaved,
}: {
  person: Person;
  address: string;
  saved: InboxSummary | null;
  loading: boolean;
  onSaved: () => void;
}) {
  const uid = useId();
  const suggested = saved ? (providerOf(saved.host)?.id ?? OTHER) : providerOfAddress(address)?.id;
  const [picked, setPicked] = useState<string>();
  const choice = picked ?? suggested;
  const provider = MAIL_PROVIDERS.find((p) => p.id === choice);
  /** The connected inbox, while its own provider is the one picked. */
  const here = saved && choice === suggested ? saved : null;
  const remove = useChange(() => api(`/people/${person.id}/mailbox`, { method: "DELETE" }));
  return (
    <section aria-labelledby={`${uid}-h`} className="flex flex-col gap-3">
      <h3 id={`${uid}-h`} className="flex items-center gap-2 text-sm font-medium">
        Their inbox {person.hasMailbox ? <Done>Connected</Done> : null}
      </h3>
      <p className="text-sm text-muted-foreground">
        While Broker Break is on, letters go out from it, answers are read in it, and links that confirm an opt-out are
        opened. Only mail with companies is kept, encrypted, on the{" "}
        <Link to="/email" className="text-primary underline">
          Email page
        </Link>
        . The rest is skipped.
      </p>
      <InboxState personId={person.id} />
      <fieldset className="flex flex-wrap gap-2" disabled={loading}>
        <legend className="mb-2 text-sm font-medium">Who runs it?</legend>
        {[...MAIL_PROVIDERS.map((p) => [p.id, p.name] as const), [OTHER, "Another"] as const].map(([id, name]) => (
          <label
            key={id}
            className={cn(
              "flex cursor-pointer items-center gap-2 rounded-lg border bg-card px-3 py-2 text-sm shadow-xs transition-colors duration-100 hover:bg-muted",
              choice === id && "border-primary bg-primary-soft font-medium",
            )}
          >
            <input
              type="radio"
              name={`${uid}-provider`}
              value={id}
              checked={choice === id}
              onChange={() => setPicked(id)}
              className="accent-primary"
            />
            {name}
          </label>
        ))}
      </fieldset>
      {choice ? (
        <div className="flex flex-col gap-4 rounded-xl border p-4">
          {provider?.signIn?.only ? (
            <InboxSignIn person={person} provider={provider.signIn.provider} saved={saved} onSaved={onSaved} />
          ) : (
            <PasswordInbox
              key={choice}
              person={person}
              address={address}
              provider={provider}
              saved={here}
              loading={loading}
              onSaved={onSaved}
            />
          )}
          {provider?.signIn && !provider.signIn.only ? (
            <Folded title={`Sign in with ${provider.signIn.provider === "google" ? "Google" : "Microsoft"} instead`}>
              <InboxSignIn person={person} provider={provider.signIn.provider} saved={saved} onSaved={onSaved} />
            </Folded>
          ) : null}
          {/* A certificate belongs to the inbox that's connected, not to one that's only picked. */}
          {here && (provider?.ownCertificate || here.certificate) ? (
            <InboxCertificate person={person} saved={here.certificate} onSaved={onSaved} />
          ) : here && choice === OTHER ? (
            <Folded title="Its certificate can't be verified?">
              <InboxCertificate person={person} saved={null} onSaved={onSaved} />
            </Folded>
          ) : provider?.ownCertificate ? (
            <p className="text-sm text-muted-foreground">
              Next, once it's connected: Bridge's certificate, a file it exports.
            </p>
          ) : null}
        </div>
      ) : null}
      {person.hasMailbox ? (
        <Button
          type="button"
          size="sm"
          variant="destructive"
          className="self-start"
          disabled={remove.isPending}
          onClick={() => remove.mutate(undefined, { onSuccess: onSaved })}
        >
          Disconnect the inbox
        </Button>
      ) : null}
      <FormError error={remove.error} />
    </section>
  );
}

function Folded({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="text-sm">
      <summary className="cursor-pointer font-medium">{title}</summary>
      <div className="mt-3">{children}</div>
    </details>
  );
}

/** Whether the connected inbox works, and why not when it doesn't. */
function InboxState({ personId }: { personId: string }) {
  const mail = useApi<MailPage>("/mail");
  const box = mail.data?.mailboxes.find((m) => m.personId === personId);
  if (!box?.connected) return null;
  if (!box.problem && !box.lastCheck) {
    return <p className="text-sm text-muted-foreground">Connected. It's read for the first time at the next check.</p>;
  }
  return box.problem ? (
    <p role="alert" className="rounded-lg border border-destructive/50 p-3 text-sm text-destructive">
      {box.problem.message}
    </p>
  ) : (
    <p className="text-sm text-lane-removed">
      It works{box.sending ? "" : ", but only for reading: no letters go out from it"}.
    </p>
  );
}

/* A user name and password ------------------------------------------------------- */

const IMAPS_PORT = 993;
const SMTPS_PORT = 465;

type Box = {
  host: string;
  port: string;
  user: string;
  password: string;
  secure: boolean;
  sends: boolean;
  sendHost: string;
  sendPort: string;
  sendSecure: boolean;
};

function startingBox(provider: MailProviderInfo | undefined, saved: InboxSummary | null, address: string): Box {
  const { imap, smtp } = provider ?? {
    imap: { host: "", port: IMAPS_PORT, secure: true },
    smtp: { host: "", port: SMTPS_PORT, secure: true },
  };
  const read = saved ?? imap;
  const send = saved?.send ?? smtp;
  return {
    host: read.host,
    port: String(read.port),
    secure: read.secure,
    user: saved?.user ?? address,
    password: "",
    // A new inbox sends unless someone says otherwise: without it, no letters go out.
    sends: saved ? Boolean(saved.send) : true,
    sendHost: send.host,
    sendPort: String(send.port),
    sendSecure: send.secure,
  };
}

function PasswordInbox({
  person,
  address,
  provider,
  saved,
  loading,
  onSaved,
}: {
  person: Person;
  address: string;
  provider: MailProviderInfo | undefined;
  saved: InboxSummary | null;
  loading: boolean;
  onSaved: () => void;
}) {
  const uid = useId();
  const [box, setBox] = useState(() => startingBox(provider, saved, address));
  const [passwordVersion, setPasswordVersion] = useState(0);
  const set = <K extends keyof Box>(k: K, v: Box[K]) => setBox((b) => ({ ...b, [k]: v }));
  const save = useChange(() =>
    api(`/people/${person.id}/mailbox`, {
      method: "PUT",
      body: {
        host: box.host.trim(),
        user: box.user.trim(),
        port: Number(box.port),
        secure: box.secure,
        // Empty keeps the saved password, for the same servers and user.
        password: box.password || undefined,
        send: box.sends ? { host: box.sendHost.trim(), port: Number(box.sendPort), secure: box.sendSecure } : null,
      },
    }),
  );
  const { errorId, invalid } = useFieldError(save.error);
  // The saved password is kept only for the same server and user (the server checks too).
  const hasPassword = Boolean(saved && !saved.signedInWith);
  const moved =
    hasPassword &&
    (box.host.trim().toLowerCase() !== saved!.host.toLowerCase() ||
      box.user.trim() !== saved!.user ||
      // Turning sending off sends the password nowhere new.
      (box.sends && box.sendHost.trim().toLowerCase() !== (saved!.send?.host.toLowerCase() ?? "")));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(undefined, {
      onSuccess: () => {
        // The password goes back to dots: it's saved now.
        set("password", "");
        setPasswordVersion((v) => v + 1);
        onSaved();
      },
    });
  };
  const servers = <Servers box={box} set={set} invalid={invalid} />;
  return (
    <form className="flex flex-col gap-4" onSubmit={submit}>
      {provider?.password ? (
        <p className="text-sm">
          {provider.password.how}{" "}
          {provider.password.link ? <Out href={provider.password.link.href}>{provider.password.link.label}</Out> : null}
        </p>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${uid}-user`}>User name</Label>
          <Input
            id={`${uid}-user`}
            {...invalid("user")}
            required
            autoComplete="off"
            placeholder="Often the whole address"
            value={box.user}
            onChange={(e) => set("user", e.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${uid}-password`}>{provider?.password?.label ?? "Password or app password"}</Label>
          <SecretInput
            key={passwordVersion}
            id={`${uid}-password`}
            saved={hasPassword}
            open={moved}
            required={!hasPassword || moved}
            value={box.password}
            onValueChange={(v) => set("password", v)}
            describedBy={`${uid}-password-help`}
            {...invalid("password", `${uid}-password-help`)}
          />
          <span id={`${uid}-password-help`} className="text-xs text-muted-foreground">
            {moved
              ? "A new server or user needs the password entered again."
              : "Saved encrypted and never shown again."}
          </span>
        </div>
      </div>
      <div className="flex items-start gap-2">
        <Checkbox
          id={`${uid}-sends`}
          className="mt-0.5"
          checked={box.sends}
          onChange={(e) => set("sends", e.target.checked)}
        />
        <div className="flex flex-col gap-0.5">
          <Label htmlFor={`${uid}-sends`}>Send letters and opt-out emails from this inbox</Label>
          <span className="text-xs text-muted-foreground">
            They come from the opt-out address above, so it should be this inbox's own address. Off, the inbox is only
            read, and companies that take requests by email aren't asked.
          </span>
        </div>
      </div>
      {provider ? <Folded title="Servers (filled in for you)">{servers}</Folded> : servers}
      <Button type="submit" className="self-start" disabled={save.isPending || loading}>
        {saved ? "Save inbox" : `Connect ${provider ? providerName(provider.imap.host) : "inbox"}`}
      </Button>
      <FormError id={errorId} error={save.error} />
    </form>
  );
}

function Servers({
  box,
  set,
  invalid,
}: {
  box: Box;
  set: <K extends keyof Box>(k: K, v: Box[K]) => void;
  invalid: (field: string) => object;
}) {
  return (
    <div className="flex flex-col gap-3">
      <ServerFields
        label="Reading server (IMAP)"
        placeholder="imap.example.com"
        encryptedHelp="Encrypted from the start (port 993). Off uses STARTTLS (port 143)."
        host={box.host}
        port={box.port}
        secure={box.secure}
        onHost={(v) => set("host", v)}
        onPort={(v) => set("port", v)}
        onSecure={(v) => set("secure", v)}
        hostProps={invalid("host")}
        portProps={invalid("port")}
      />
      {box.sends ? (
        <ServerFields
          label="Sending server (SMTP)"
          placeholder="smtp.example.com"
          encryptedHelp="Encrypted from the start (port 465). Off uses STARTTLS (port 587)."
          host={box.sendHost}
          port={box.sendPort}
          secure={box.sendSecure}
          onHost={(v) => set("sendHost", v)}
          onPort={(v) => set("sendPort", v)}
          onSecure={(v) => set("sendSecure", v)}
          hostProps={invalid("send")}
        />
      ) : null}
    </div>
  );
}

function ServerFields(p: {
  label: string;
  placeholder: string;
  encryptedHelp: string;
  host: string;
  port: string;
  secure: boolean;
  onHost: (v: string) => void;
  onPort: (v: string) => void;
  onSecure: (v: boolean) => void;
  hostProps?: object;
  portProps?: object;
}) {
  const uid = useId();
  return (
    <div className="grid gap-3 sm:grid-cols-[1fr_6rem]">
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${uid}-host`}>{p.label}</Label>
        <Input
          id={`${uid}-host`}
          {...p.hostProps}
          required
          placeholder={p.placeholder}
          value={p.host}
          onChange={(e) => p.onHost(e.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${uid}-port`}>Port</Label>
        <Input
          id={`${uid}-port`}
          {...p.portProps}
          required
          inputMode="numeric"
          value={p.port}
          onChange={(e) => p.onPort(e.target.value)}
        />
      </div>
      <div className="flex items-center gap-2 sm:col-span-2">
        <Checkbox id={`${uid}-secure`} checked={p.secure} onChange={(e) => p.onSecure(e.target.checked)} />
        <Label htmlFor={`${uid}-secure`} className="font-normal">
          {p.encryptedHelp}
        </Label>
      </div>
    </div>
  );
}
