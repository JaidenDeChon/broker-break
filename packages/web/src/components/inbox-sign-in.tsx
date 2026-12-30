import { useCallback, useEffect, useId, useRef, useState } from "react";
import { api, type InboxSummary, type MailSignIn, type Person, useApi, useChange } from "../lib/api";
import { sendsAtStart } from "../lib/inbox-form";
import { SIGN_IN_NAMES, type SignInProvider } from "../lib/mail-providers";
import { CredentialField, Out, Steps } from "./integrations";
import { Loading } from "./page";
import { Button } from "./ui/button";
import { CopyButton } from "./ui/copy-button";
import { Checkbox, FormError, Input, Label, useFieldError } from "./ui/form";

/**
 * Signing an inbox in on Microsoft's or Google's own page, so no password is
 * ever typed here. Each needs a client ID the household makes once, free, and
 * uses for everyone in it.
 */

const SECOND_MS = 1000;
/** When an answer doesn't say how often to ask. */
const CHECK_EVERY_SECONDS = 5;

export function InboxSignIn({
  person,
  provider,
  saved,
  onSaved,
}: {
  person: Person;
  provider: SignInProvider;
  saved: InboxSummary | null;
  onSaved: () => void;
}) {
  const path = `/people/${person.id}/mailbox/sign-in`;
  const uid = useId();
  // Google's page finishes the sign-in on its own, so a waiting one is looked at until it ends.
  const status = useApi<MailSignIn>(path, {
    refetchInterval: (q) => (q.state.data?.state === "waiting" ? CHECK_EVERY_SECONDS * SECOND_MS : false),
  });
  const { refetch } = status;
  const look = useCallback(() => void refetch(), [refetch]);
  const [send, setSend] = useState(sendsAtStart(saved));
  const start = useChange(() => api<MailSignIn>(path, { method: "POST", body: { provider, send } }));
  const cancel = useChange(() => api(path, { method: "DELETE" }));
  const d = status.data;
  const before = useRef(d?.state);
  useEffect(() => {
    if (before.current === "waiting" && d?.state === "done") onSaved();
    before.current = d?.state;
  }, [d?.state, onSaved]);
  const waiting = d?.state === "waiting" && d.provider === provider;
  // The button that was pressed goes away when the code appears, and the other way round, so focus follows,
  // unless it is somewhere else on the page by now.
  const block = useRef<HTMLElement>(null);
  const was = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    const at = document.activeElement;
    const free = !at || at === document.body || block.current?.contains(at);
    if (was.current !== undefined && was.current !== waiting && free) block.current?.focus();
    if (d) was.current = waiting;
  }, [waiting, d]);
  const info = d?.providers.find((p) => p.id === provider);
  if (!d || !info) return <Loading error={status.error} />;
  const signedIn = saved?.signedInWith === provider;
  return (
    <section
      ref={block}
      tabIndex={-1}
      aria-label={`Sign in with ${SIGN_IN_NAMES[provider]}`}
      className="flex flex-col gap-4 rounded-lg text-sm"
    >
      <p role="status" className="sr-only">
        {waiting
          ? d.userCode
            ? `Type the code ${d.userCode} on ${info.name}'s page.`
            : `Open ${info.name}'s page.`
          : ""}
      </p>
      <ClientId provider={provider} source={info.client} />
      {waiting ? (
        <>
          {d.userCode ? <TypeTheCode signIn={d} path={path} onChecked={look} /> : null}
          {d.url ? <GooglePage signIn={d} path={path} /> : null}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="self-start"
            disabled={cancel.isPending}
            onClick={() => cancel.mutate(undefined)}
          >
            Stop signing in
          </Button>
        </>
      ) : info.client ? (
        <>
          <div className="flex items-start gap-2">
            <Checkbox
              id={`${uid}-send`}
              className="mt-0.5"
              checked={send}
              onChange={(e) => setSend(e.target.checked)}
            />
            <Label htmlFor={`${uid}-send`} className="font-normal">
              Send letters and opt-out emails from this inbox too. Off, it's only read.
            </Label>
          </div>
          <Button
            type="button"
            className="self-start"
            variant={signedIn ? "outline" : "default"}
            disabled={start.isPending}
            onClick={() => start.mutate(undefined)}
          >
            {signedIn ? `Sign in with ${info.name} again` : `Sign in with ${info.name}`}
          </Button>
          {d.state === "failed" && d.provider === provider && d.problem ? (
            <FormError error={{ message: d.problem }} />
          ) : null}
        </>
      ) : null}
      <FormError error={start.error ?? cancel.error} />
    </section>
  );
}

/** Microsoft: a short code to type on its page. The app asks whether it's done until it is. */
function TypeTheCode({ signIn, path, onChecked }: { signIn: MailSignIn; path: string; onChecked: () => void }) {
  const [error, setError] = useState<{ message: string } | null>(null);
  const everyMs = (signIn.checkEverySeconds ?? CHECK_EVERY_SECONDS) * SECOND_MS;
  useEffect(() => {
    // The next check is set once this one is answered, so two never overlap.
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const next = () => {
      timer = setTimeout(async () => {
        try {
          await api(`${path}/check`, { method: "POST" });
          if (stopped) return;
          setError(null);
          onChecked();
        } catch (e) {
          if (stopped) return;
          setError(e as Error);
        }
        next();
      }, everyMs);
    };
    next();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [path, everyMs, onChecked]);
  return (
    <div className="flex flex-col gap-3">
      <p>
        Open {SIGN_IN_NAMES.microsoft}'s page, type this code, and pick the opt-out account. This page notices by itself
        when you're done.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <output className="rounded-lg border bg-muted/40 px-4 py-2 font-mono text-lg font-semibold tracking-widest">
          {signIn.userCode}
        </output>
        <CopyButton text={signIn.userCode ?? ""} label="Copy the code" />
        {signIn.page ? <Out href={signIn.page}>Open {SIGN_IN_NAMES.microsoft}'s page</Out> : null}
      </div>
      <FormError error={error} />
    </div>
  );
}

/** Google: its page comes back to this app by itself, or its last address is pasted here. */
function GooglePage({ signIn, path }: { signIn: MailSignIn; path: string }) {
  const uid = useId();
  const [address, setAddress] = useState("");
  const finish = useChange(() => api(`${path}/finish`, { method: "POST", body: { address } }));
  const { errorId, invalid } = useFieldError(finish.error);
  return (
    <div className="flex flex-col gap-3">
      <p>
        <Out href={signIn.url ?? ""}>Open {SIGN_IN_NAMES.google}'s page</Out> and pick the opt-out account. Then close
        it and come back.
      </p>
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          finish.mutate(undefined);
        }}
      >
        <Label htmlFor={`${uid}-finish`} className="font-normal">
          If the last page didn't load, which happens when Broker Break runs on another computer, paste its address
          here:
        </Label>
        <div className="flex flex-wrap gap-2">
          <Input
            id={`${uid}-finish`}
            {...invalid("address")}
            className="max-w-md"
            placeholder="http://127.0.0.1:4321/?state=…"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
          />
          <Button type="submit" variant="outline" disabled={finish.isPending || !address.trim()}>
            Finish
          </Button>
        </div>
        <FormError id={errorId} error={finish.error} />
      </form>
    </div>
  );
}

/* The client ID ------------------------------------------------------------------- */

const CLIENTS = {
  microsoft: {
    credential: "microsoft_mail",
    what: "Microsoft client ID",
    fields: [
      { id: "clientId", label: "Application (client) ID", placeholder: "00000000-0000-0000-0000-000000000000" },
      { id: "tenant", label: "Directory (tenant) ID, only for work or school", optional: true },
    ],
    steps: (
      <Steps>
        <li>
          In{" "}
          <Out href="https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade">
            Microsoft Entra
          </Out>
          , press New registration. Name it anything, and pick "Personal Microsoft accounts only" for an Outlook.com or
          Hotmail address.
        </li>
        <li>Open Authentication and turn on "Allow public client flows".</li>
        <li>Copy the Application (client) ID from its Overview into the box below.</li>
      </Steps>
    ),
  },
  google: {
    credential: "google_mail",
    what: "Google client ID",
    fields: [
      { id: "clientId", label: "Client ID", placeholder: "….apps.googleusercontent.com" },
      { id: "clientSecret", label: "Client secret" },
    ],
    steps: (
      <Steps>
        <li>
          In the <Out href="https://console.cloud.google.com/projectcreate">Google Cloud console</Out>, make a project
          and turn on the <Out href="https://console.cloud.google.com/apis/library/gmail.googleapis.com">Gmail API</Out>
          .
        </li>
        <li>
          Under <Out href="https://console.cloud.google.com/auth/audience">Audience</Out>, pick External and publish the
          app. Left in testing, Google ends each sign-in after a week.
        </li>
        <li>
          Under <Out href="https://console.cloud.google.com/auth/clients">Clients</Out>, create one of the type Desktop
          app, and copy its ID and secret into the boxes below.
        </li>
      </Steps>
    ),
  },
} as const;

function ClientId({ provider, source }: { provider: SignInProvider; source: "environment" | "dashboard" | null }) {
  const c = CLIENTS[provider];
  const name = SIGN_IN_NAMES[provider];
  const form = <CredentialField name={c.credential} source={source} what={c.what} fields={[...c.fields]} />;
  if (source) {
    return (
      <details>
        <summary className="cursor-pointer text-muted-foreground">The {c.what} is saved</summary>
        <div className="mt-3">{form}</div>
      </details>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <p>
        {name} only lets an app into an inbox with a client ID. It's free, takes a few minutes, and one works for
        everyone in the household.
      </p>
      {c.steps}
      {form}
    </div>
  );
}
