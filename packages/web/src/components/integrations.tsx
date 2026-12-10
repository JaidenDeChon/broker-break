import { Link } from "@tanstack/react-router";
import { ExternalLink } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useId, useState } from "react";
import { api, type CredentialName, type Person, type SetupProgress, useChange, useReveal } from "../lib/api";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Checkbox, FormError, Input, Label, SavedSecret, SecretInput, useFieldError } from "./ui/form";

/**
 * Setup for the optional services (Discord, text messages, breach watch) and
 * each person's opt-out inbox. Used by the setup wizard, Settings and a
 * person's page, so each lives in one place. Secrets go in once and are
 * sealed on the server; nothing here ever reads one back.
 */

/** A link out, marked as leaving the app. */
export function Out({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className="inline-flex items-center gap-1 text-primary underline"
    >
      {children}
      <ExternalLink aria-hidden className="size-3" />
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}

export function Done({ children }: { children: ReactNode }) {
  return <Badge className="border-lane-removed text-lane-removed">{children}</Badge>;
}

/** Numbered how-to steps. */
export function Steps({ children }: { children: ReactNode }) {
  return <ol className="flex list-decimal flex-col gap-1.5 pl-5 text-sm">{children}</ol>;
}

type Field = { id: string; label: string; placeholder?: string };

/**
 * A secret: where it's set, and a form to paste one. Values made of several
 * fields (Twilio's SID and token) are joined with ":" before they're sent.
 */
function CredentialField({
  name,
  source,
  fields,
  what,
}: {
  name: CredentialName;
  source: "environment" | "dashboard" | null;
  fields: Field[];
  /** "bot token", "Twilio account": for the status line. */
  what: string;
}) {
  const uid = useId();
  const [replacing, setReplacing] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const save = useChange((value: string) => api(`/credentials/${name}`, { method: "PUT", body: { value } }));
  const forget = useChange(() => api(`/credentials/${name}`, { method: "DELETE" }));
  const { errorId, invalid } = useFieldError(save.error);
  // A saved one shows as locked dots: the dashboard never gets it back.
  const locked = source !== null && !replacing;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(fields.map((f) => (values[f.id] ?? "").trim()).join(":"), {
      onSuccess: () => {
        setValues({});
        setReplacing(false);
      },
    });
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map((f) => (
          <div key={f.id} className="flex flex-col gap-1">
            <Label htmlFor={`${uid}cred-${f.id}`}>{f.label}</Label>
            {locked ? (
              <SavedSecret id={`${uid}cred-${f.id}`} aria-describedby={`${uid}cred-status`} />
            ) : (
              <Input
                id={`${uid}cred-${f.id}`}
                {...invalid(f.id)}
                type="password"
                required
                autoComplete="off"
                spellCheck={false}
                placeholder={f.placeholder}
                value={values[f.id] ?? ""}
                onChange={(e) => setValues({ ...values, [f.id]: e.target.value })}
              />
            )}
          </div>
        ))}
      </div>
      {source === "environment" && locked ? (
        <p id={`${uid}cred-status`} className="flex flex-wrap items-center gap-2 text-sm">
          <Done>Set</Done> The {what} was set up outside the dashboard (a secrets file or the environment). Change it
          there.
        </p>
      ) : locked ? (
        <div className="flex flex-wrap items-center gap-2">
          <span id={`${uid}cred-status`} className="flex items-center gap-2 text-sm">
            <Done>Saved</Done> Encrypted on this computer, and never shown again.
          </span>
          <Button type="button" size="sm" variant="outline" onClick={() => setReplacing(true)}>
            Replace
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            onClick={() => forget.mutate(undefined)}
            disabled={forget.isPending}
          >
            Remove
          </Button>
        </div>
      ) : (
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={save.isPending}>
            Save {what}
          </Button>
          {replacing ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setValues({});
                setReplacing(false);
                save.reset();
              }}
            >
              Cancel
            </Button>
          ) : null}
        </div>
      )}
      <FormError id={errorId} error={save.error ?? forget.error} />
    </form>
  );
}

const ids = (text: string) =>
  text
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

export function DiscordSetup({ progress }: { progress: SetupProgress["discord"] }) {
  const uid = useId();
  const [channel, setChannel] = useState(progress.channelId ?? "");
  const [users, setUsers] = useState(progress.allowedUserIds.join(", "));
  const save = useChange(() =>
    api("/discord", { method: "PUT", body: { channelId: channel.trim(), allowedUserIds: ids(users) } }),
  );
  const test = useChange(() => api<{ ok: boolean }>("/discord/test", { method: "POST" }));
  const { errorId, invalid } = useFieldError(save.error);
  const changed = channel.trim() !== (progress.channelId ?? "") || ids(users).join() !== progress.allowedUserIds.join();
  return (
    <div className="flex flex-col gap-5">
      <p className="text-sm">
        Steps that need a person (a phone call, a puzzle meant to stop bots) are posted to a Discord channel you pick.
        Reply to one with "done" or "skip" to answer it from your phone. It's free.
      </p>
      <Steps>
        <li>
          In the <Out href="https://discord.com/developers/applications">Discord Developer Portal</Out>, make a New
          Application, open Bot, and press Reset Token to copy its token.
        </li>
        <li>On the same Bot page, turn on Message Content Intent.</li>
        <li>
          Under OAuth2, pick the bot scope with View Channels, Send Messages, Read Message History and Add Reactions,
          and open the link to add it to your server.
        </li>
        <li>
          In Discord, turn on Settings &gt; Advanced &gt; Developer Mode. Then right-click the channel and each person
          who may answer, and pick Copy ID.
        </li>
      </Steps>
      <CredentialField
        name="discord_token"
        source={progress.token}
        what="bot token"
        fields={[{ id: "token", label: "Bot token", placeholder: "Paste the token" }]}
      />
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          test.reset();
          save.mutate(undefined);
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${uid}discord-channel`}>Channel ID</Label>
            <Input
              id={`${uid}discord-channel`}
              {...invalid("channelId")}
              required
              inputMode="numeric"
              placeholder="112233445566778899"
              value={channel}
              onChange={(e) => setChannel(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${uid}discord-users`}>Who may answer (user IDs)</Label>
            <Input
              id={`${uid}discord-users`}
              required
              placeholder="998877665544332211, 887766554433221100"
              value={users}
              onChange={(e) => setUsers(e.target.value)}
              {...invalid("allowedUserIds", `${uid}discord-users-help`)}
            />
            <span id={`${uid}discord-users-help`} className="text-xs text-muted-foreground">
              Replies from anyone else in the channel are ignored.
            </span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" disabled={save.isPending || !changed}>
            Save channel
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!progress.done || changed || test.isPending}
            title={progress.done ? undefined : "Save the token and channel first"}
            onClick={() => test.mutate(undefined)}
          >
            Send a test message
          </Button>
          <span className="text-sm" aria-live="polite">
            {test.isPending ? "Sending..." : test.data ? "✓ Sent. Check the channel." : null}
          </span>
        </div>
        <FormError id={errorId} error={save.error ?? test.error} />
      </form>
      {progress.done ? (
        <p className="text-sm text-muted-foreground">
          The dashboard posts new steps and reads replies about every 30 seconds while it's running.
        </p>
      ) : null}
    </div>
  );
}

const numbers = (text: string) =>
  text
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

export function SmsSetup({ progress }: { progress: SetupProgress["sms"] }) {
  const uid = useId();
  const [from, setFrom] = useState(progress.from ?? "");
  const [to, setTo] = useState("");
  // The saved numbers fill the field (reading them is logged), so it shows what's set.
  const saved = useReveal<string[]>(progress.numbers ? "/sms/numbers" : null);
  useEffect(() => {
    if (saved.data) setTo(saved.data.join(", "));
  }, [saved.data]);
  const save = useChange(() => api("/sms", { method: "PUT", body: { from: from.trim(), to: numbers(to) } }));
  const { errorId, invalid } = useFieldError(save.error);
  // Until the saved numbers load, saving would replace them with what's typed.
  const loading = progress.numbers > 0 && !saved.data;
  const changed = from.trim() !== (progress.from ?? "") || numbers(to).join() !== (saved.data ?? []).join();
  return (
    <div className="flex flex-col gap-5">
      <p className="text-sm">
        The same steps, by text message, through Twilio. Twilio charges for the number and each text, so this is
        optional; Discord is free. Reply to a text like "12 done".
      </p>
      <Steps>
        <li>
          Make an account in the <Out href="https://console.twilio.com">Twilio Console</Out> and buy a phone number that
          can send texts.
        </li>
        <li>
          In the US, carriers only deliver texts from a number that's registered (A2P 10DLC, or toll-free verification).
          Twilio walks you through it; it can take a few days.
        </li>
        <li>Copy the Account SID and Auth Token from the console's home page.</li>
      </Steps>
      <section className="flex flex-col gap-2" aria-label="Twilio account">
        <h3 className="text-sm font-medium">Twilio account</h3>
        <CredentialField
          name="twilio"
          source={progress.credentials}
          what="Twilio account"
          fields={[
            { id: "sid", label: "Account SID", placeholder: "AC..." },
            { id: "token", label: "Auth token" },
          ]}
        />
      </section>
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          // A reveal isn't refetched on its own; after a first save it loads once there is something saved.
          save.mutate(undefined, { onSuccess: () => void (progress.numbers && saved.refetch()) });
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${uid}sms-from`}>Your Twilio number</Label>
            <Input
              id={`${uid}sms-from`}
              {...invalid("from")}
              required
              type="tel"
              placeholder="+16025550100"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${uid}sms-to`}>Numbers to text</Label>
            <Input
              id={`${uid}sms-to`}
              required
              type="tel"
              placeholder="+16025550101, +16025550102"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              {...invalid("to", `${uid}sms-to-help`)}
            />
            <span id={`${uid}sms-to-help`} className="text-xs text-muted-foreground">
              Only replies from these numbers count.
            </span>
          </div>
        </div>
        <Button type="submit" size="sm" className="self-start" disabled={save.isPending || loading || !changed}>
          Save numbers
        </Button>
        <FormError id={errorId} error={save.error ?? saved.error} />
      </form>
    </div>
  );
}

export function BreachWatchSetup({ progress }: { progress: SetupProgress["breachWatch"] }) {
  return (
    <div className="flex flex-col gap-5">
      <p className="text-sm">
        Checks everyone's email addresses against Have I Been Pwned, and tells you when one shows up in a new data
        breach. No AI runs for this, so it uses no tokens. It needs an HIBP API key, which is a paid subscription.
      </p>
      <Steps>
        <li>
          Buy a key on <Out href="https://haveibeenpwned.com/API/Key">haveibeenpwned.com</Out>. The lowest tier is
          plenty for a household.
        </li>
        <li>Paste it below. How often it checks is under How often to check.</li>
      </Steps>
      <CredentialField
        name="hibp_key"
        source={progress.key}
        what="HIBP key"
        fields={[{ id: "key", label: "API key", placeholder: "32 letters and digits" }]}
      />
    </div>
  );
}

/** Common providers: where mail is read, and where it's sent from with the same login. */
const MAIL_HOSTS = [
  ["Gmail", "imap.gmail.com", { host: "smtp.gmail.com", port: 465, secure: true }],
  ["iCloud", "imap.mail.me.com", { host: "smtp.mail.me.com", port: 587, secure: false }],
  ["Outlook", "outlook.office365.com", { host: "smtp.office365.com", port: 587, secure: false }],
  ["Fastmail", "imap.fastmail.com", { host: "smtp.fastmail.com", port: 465, secure: true }],
] as const;

/** "Gmail" for imap.gmail.com, or the server's own name for one that isn't common. */
export const providerName = (imapHost: string) =>
  MAIL_HOSTS.find(([, imap]) => imap === imapHost.toLowerCase())?.[0] ?? imapHost;

type SendServer = { host: string; port: number; secure: boolean };
type Inbox = {
  optOutEmail: string | null;
  mailbox: { host: string; port: number; user: string; secure: boolean; send: SendServer | null } | null;
};
const EMPTY_BOX = {
  host: "",
  port: "993",
  user: "",
  password: "",
  secure: true,
  sends: false,
  sendHost: "",
  sendPort: "",
  sendSecure: true,
};

/** The sending server a provider uses with this IMAP server, when it's a common one. */
const sendServerFor = (imapHost: string) => MAIL_HOSTS.find(([, imap]) => imap === imapHost.trim().toLowerCase())?.[2];

/** A person's opt-out email address and the inbox it lands in, filled in with what's saved. */
export function PersonInbox({ person }: { person: Person }) {
  const uid = useId();
  // What's saved fills the form (reading it is logged). The inbox password never comes back.
  const path = person.hasOptOutEmail || person.hasMailbox ? `/people/${person.id}/inbox` : null;
  const saved = useReveal<Inbox>(path);
  const [email, setEmail] = useState("");
  const [box, setBox] = useState(EMPTY_BOX);
  const [passwordVersion, setPasswordVersion] = useState(0);
  // Each part follows only its own saved value, so saving one form keeps unsaved edits in the other.
  const savedEmail = saved.data?.optOutEmail ?? "";
  const savedBox = saved.data?.mailbox;
  useEffect(() => setEmail(savedEmail), [savedEmail]);
  useEffect(() => {
    if (savedBox) {
      const { send, ...rest } = savedBox;
      setBox({
        ...rest,
        port: String(savedBox.port),
        password: "",
        sends: Boolean(send),
        sendHost: send?.host ?? "",
        sendPort: send ? String(send.port) : "",
        sendSecure: send?.secure ?? true,
      });
    }
  }, [savedBox]);
  // A reveal isn't refetched on its own. Before anything was saved there's none yet: it loads once there is.
  const refresh = () => {
    if (path) void saved.refetch();
  };
  const saveEmail = useChange(() =>
    api(`/people/${person.id}`, { method: "PATCH", body: { optOutEmail: email.trim() } }),
  );
  const saveBox = useChange(() =>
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
  const removeBox = useChange(() => api(`/people/${person.id}/mailbox`, { method: "DELETE" }));
  const emailError = useFieldError(saveEmail.error);
  const boxError = useFieldError(saveBox.error);
  const set = (k: keyof typeof box, v: string | boolean) => setBox({ ...box, [k]: v });
  const idp = `${uid}inbox`;
  // The saved password is kept only for the same server and user (the server checks too).
  const sendHost = box.sends ? box.sendHost.trim().toLowerCase() : "";
  const moved =
    Boolean(savedBox) &&
    (box.host.trim().toLowerCase() !== savedBox!.host.toLowerCase() ||
      box.user.trim() !== savedBox!.user ||
      // Turning sending off sends the password nowhere new.
      (box.sends && sendHost !== (savedBox!.send?.host.toLowerCase() ?? "")));
  const turnOnSending = (on: boolean) => {
    const preset = sendServerFor(box.host);
    setBox({
      ...box,
      sends: on,
      ...(on && !box.sendHost && preset
        ? { sendHost: preset.host, sendPort: String(preset.port), sendSecure: preset.secure }
        : {}),
    });
  };
  // Until what's saved has loaded, the forms would save over it with blanks.
  const loading = Boolean(path) && !saved.data;
  return (
    <div className="flex flex-col gap-5">
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          saveEmail.mutate(undefined, { onSuccess: refresh });
        }}
      >
        <Label htmlFor={`${idp}-email`} className="flex items-center gap-2">
          Email for opt-out forms {person.hasOptOutEmail ? <Done>Set</Done> : null}
        </Label>
        <div className="flex flex-wrap gap-2">
          <Input
            id={`${idp}-email`}
            {...emailError.invalid("optOutEmail", `${idp}-email-help`)}
            type="email"
            required
            className="max-w-sm"
            placeholder="jane.optout@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <Button
            type="submit"
            size="sm"
            variant="outline"
            className="h-9"
            disabled={saveEmail.isPending || loading || email.trim() === savedEmail}
          >
            Save
          </Button>
        </div>
        <p id={`${idp}-email-help`} className="text-xs text-muted-foreground">
          A separate address (an alias works) keeps their real one off broker sites.
        </p>
        <FormError id={emailError.errorId} error={saveEmail.error ?? saved.error} />
      </form>

      <div className="flex flex-col gap-2">
        <h3 className="flex items-center gap-2 text-sm font-medium">
          Read confirmation emails {person.hasMailbox ? <Done>Connected</Done> : null}
        </h3>
        <p className="text-sm text-muted-foreground">
          Some sites only remove a listing after a link they email is clicked. With the inbox connected, the app finds
          those links itself; without it, you're asked to click them. Emails from broker sites are kept, encrypted, on
          the{" "}
          <Link to="/email" className="text-primary underline">
            Email page
          </Link>
          ; the rest of the inbox is skipped and never kept.
        </p>
        <form
          className="flex flex-col gap-3 rounded-lg border p-3"
          onSubmit={(e) => {
            e.preventDefault();
            saveBox.mutate(undefined, {
              onSuccess: () => {
                // The password goes back to dots: it's saved now.
                setBox((b) => ({ ...b, password: "" }));
                setPasswordVersion((v) => v + 1);
                refresh();
              },
            });
          }}
        >
          <p className="text-xs text-muted-foreground">
            Common servers: {MAIL_HOSTS.map(([n, h]) => `${n} ${h}`).join(" · ")}. Most providers want an app password
            here, not your usual one.
          </p>
          <div className="grid gap-3 sm:grid-cols-[1fr_6rem]">
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${idp}-host`}>IMAP server</Label>
              <Input
                id={`${idp}-host`}
                {...boxError.invalid("host")}
                required
                placeholder="imap.example.com"
                value={box.host}
                onChange={(e) => {
                  // A new provider brings its own sending server, so the old one isn't kept by mistake.
                  const preset = sendServerFor(e.target.value);
                  setBox({
                    ...box,
                    host: e.target.value,
                    ...(box.sends && preset
                      ? { sendHost: preset.host, sendPort: String(preset.port), sendSecure: preset.secure }
                      : {}),
                  });
                }}
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${idp}-port`}>Port</Label>
              <Input
                id={`${idp}-port`}
                {...boxError.invalid("port")}
                required
                inputMode="numeric"
                value={box.port}
                onChange={(e) => set("port", e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1 sm:col-span-2">
              <Label htmlFor={`${idp}-user`}>User name</Label>
              <Input
                id={`${idp}-user`}
                {...boxError.invalid("user")}
                required
                autoComplete="off"
                value={box.user}
                onChange={(e) => set("user", e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1 sm:col-span-2">
              <Label htmlFor={`${idp}-password`}>Password or app password</Label>
              <SecretInput
                key={passwordVersion}
                id={`${idp}-password`}
                saved={person.hasMailbox}
                open={moved}
                required={!person.hasMailbox || moved}
                value={box.password}
                onValueChange={(v) => set("password", v)}
                describedBy={person.hasMailbox ? `${idp}-password-help` : undefined}
                {...boxError.invalid("password", person.hasMailbox ? `${idp}-password-help` : undefined)}
              />
              {person.hasMailbox ? (
                <span id={`${idp}-password-help`} className="text-xs text-muted-foreground">
                  {moved
                    ? "A new server or user needs the password entered again."
                    : "Saved encrypted and never shown again. A new server or user needs it entered again."}
                </span>
              ) : null}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Checkbox id={`${idp}-secure`} checked={box.secure} onChange={(e) => set("secure", e.target.checked)} />
            <Label htmlFor={`${idp}-secure`} className="font-normal">
              Encrypted from the start (port 993). Off uses STARTTLS (port 143).
            </Label>
          </div>
          <div className="flex flex-col gap-3 rounded-md border border-dashed p-3">
            <div className="flex items-start gap-2">
              <Checkbox id={`${idp}-sends`} checked={box.sends} onChange={(e) => turnOnSending(e.target.checked)} />
              <div className="flex flex-col gap-0.5">
                <Label htmlFor={`${idp}-sends`}>Send opt-out emails from this inbox</Label>
                <span className="text-xs text-muted-foreground">
                  Some sites take opt-outs by email, and some block the agent but list an address to write to. With this
                  on, the app writes to them for this person, with only what that site needs to find them, and watches
                  this inbox for replies. Off, you get a task with the address instead. The emails come from the opt-out
                  address above, so it should be this inbox's own address.
                </span>
              </div>
            </div>
            {box.sends ? (
              <div className="grid gap-3 sm:grid-cols-[1fr_6rem]">
                <div className="flex flex-col gap-1">
                  <Label htmlFor={`${idp}-send-host`}>Sending server (SMTP)</Label>
                  <Input
                    id={`${idp}-send-host`}
                    {...boxError.invalid("send")}
                    required
                    placeholder="smtp.example.com"
                    value={box.sendHost}
                    onChange={(e) => set("sendHost", e.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label htmlFor={`${idp}-send-port`}>Port</Label>
                  <Input
                    id={`${idp}-send-port`}
                    required
                    inputMode="numeric"
                    value={box.sendPort}
                    onChange={(e) => set("sendPort", e.target.value)}
                  />
                </div>
                <div className="flex items-center gap-2 sm:col-span-2">
                  <Checkbox
                    id={`${idp}-send-secure`}
                    checked={box.sendSecure}
                    onChange={(e) => set("sendSecure", e.target.checked)}
                  />
                  <Label htmlFor={`${idp}-send-secure`} className="font-normal">
                    Encrypted from the start (port 465). Off uses STARTTLS (port 587).
                  </Label>
                </div>
                <p className="text-xs text-muted-foreground sm:col-span-2">
                  It signs in with the same user name and password as above.
                  {sendServerFor(box.host) ? " Filled in for your provider." : ""}
                </p>
              </div>
            ) : null}
          </div>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={saveBox.isPending || loading}>
              {person.hasMailbox ? "Save inbox" : "Connect inbox"}
            </Button>
            {person.hasMailbox ? (
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={removeBox.isPending}
                onClick={() =>
                  removeBox.mutate(undefined, {
                    onSuccess: () => {
                      setBox(EMPTY_BOX);
                      setPasswordVersion((v) => v + 1);
                      refresh();
                    },
                  })
                }
              >
                Disconnect
              </Button>
            ) : null}
          </div>
        </form>
        <FormError id={boxError.errorId} error={saveBox.error ?? removeBox.error} />
      </div>
    </div>
  );
}
