import { ExternalLink } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useId, useState } from "react";
import { api, type CredentialName, type SetupProgress, useChange, useReveal } from "../lib/api";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { FormError, Input, Label, SavedSecret, useFieldError } from "./ui/form";

/**
 * Setup for the optional services (Discord, text messages, breach watch).
 * Used by the setup wizard and Settings, so each lives in one place. A
 * person's opt-out inbox is in person-inbox.tsx. Secrets go in once and are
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

type Field = { id: string; label: string; placeholder?: string; optional?: boolean };

/**
 * A secret: where it's set, and a form to paste one. Values made of several
 * fields (Twilio's SID and token) are joined with ":" before they're sent.
 */
export function CredentialField({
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
    const parts = fields.map((f) => (values[f.id] ?? "").trim());
    // An optional field left empty is left out, with its separator.
    save.mutate(parts.filter((v, i) => v || !fields[i]!.optional).join(":"), {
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
                required={!f.optional}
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
