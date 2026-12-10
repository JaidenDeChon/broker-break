import { LockKeyhole } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { api, type HelperJob, useApi } from "../lib/api";
import { HelperJobView, HelperNote, useHelperJob } from "./helper-ui";
import { Loading } from "./page";
import { Button } from "./ui/button";
import { Checkbox, FormError, Input, Label } from "./ui/form";

/**
 * Settings > Passphrase (optional): lock the key file with a passphrase that
 * is asked for on this page after every start, change it, or take it off.
 * The helper writes the new key file and restarts Broker Break.
 */
export function PassphraseSettings() {
  const uid = useId();
  const vault = useApi<{ passphrase: boolean }>("/vault");
  const [password, setPassword] = useState("");
  const { helper, job, run, ready } = useHelperJob("passphrase", (passphrase: string | null) =>
    api<HelperJob>("/vault", { method: "PUT", body: { passphrase, password } }),
  );
  const [first, setFirst] = useState("");
  const [again, setAgain] = useState("");
  const [understood, setUnderstood] = useState(false);
  if (!vault.data || !helper.data) return <Loading error={vault.error ?? helper.error} />;
  const on = vault.data.passphrase;
  const mismatch = again.length > 0 && first !== again;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    run.mutate(first, {
      onSuccess: () => {
        setFirst("");
        setAgain("");
        setPassword("");
        setUnderstood(false);
      },
    });
  };
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        The key that opens everything is kept in a file on this computer. With a passphrase, that file is locked too:
        after every restart (of Broker Break or the computer), this page asks for the passphrase before anything runs,
        including scheduled work. Without one, Broker Break starts on its own. Either way the recovery code under
        Backups still opens it.
      </p>
      <p className="flex items-center gap-2 text-sm font-medium">
        <LockKeyhole aria-hidden className="size-4" />
        {on ? "This install has a passphrase." : "This install has no passphrase."}
      </p>
      <HelperNote helper={helper.data} what="Changing the passphrase" />
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${uid}-pw`}>Your dashboard password, to confirm it's you</Label>
        <Input
          id={`${uid}-pw`}
          type="password"
          autoComplete="current-password"
          className="w-64"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>
      <form className="flex flex-col gap-3" onSubmit={submit} aria-labelledby={`${uid}-h`}>
        <h3 id={`${uid}-h`} className="font-medium">
          {on ? "Change the passphrase" : "Add a passphrase"}
        </h3>
        <div className="flex flex-wrap gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${uid}-p1`}>Passphrase (12 characters or more)</Label>
            <Input
              id={`${uid}-p1`}
              type="password"
              autoComplete="new-password"
              minLength={12}
              className="w-64"
              value={first}
              onChange={(e) => setFirst(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${uid}-p2`}>The same again</Label>
            <Input
              id={`${uid}-p2`}
              type="password"
              autoComplete="new-password"
              className="w-64"
              aria-invalid={mismatch || undefined}
              value={again}
              onChange={(e) => setAgain(e.target.value)}
            />
          </div>
        </div>
        {mismatch ? <p className="text-sm text-destructive">The two don't match yet.</p> : null}
        <div className="flex items-start gap-2 text-sm">
          <Checkbox
            id={`${uid}-ok`}
            className="mt-1"
            checked={understood}
            onChange={(e) => setUnderstood(e.target.checked)}
          />
          <label htmlFor={`${uid}-ok`}>
            I've saved the passphrase somewhere safe. Broker Break restarts now and asks for it; until someone types it,
            nothing runs.
          </label>
        </div>
        <Button
          type="submit"
          className="self-start"
          disabled={!ready || run.isPending || !password || first.length < 12 || first !== again || !understood}
        >
          {on ? "Change the passphrase" : "Add the passphrase"}
        </Button>
      </form>
      {on ? (
        <div className="flex flex-col gap-2">
          <h3 className="font-medium">Take the passphrase off</h3>
          <p className="text-sm text-muted-foreground">Broker Break restarts and from then on starts on its own.</p>
          <Button
            variant="outline"
            className="self-start"
            disabled={!ready || run.isPending || !password}
            onClick={() => run.mutate(null, { onSuccess: () => setPassword("") })}
          >
            Take it off
          </Button>
        </div>
      ) : null}
      {job ? (
        <HelperJobView
          job={job}
          working={(step) => `Saving the key file and restarting${step ? `: ${step}` : ""}…`}
          done="Done. Broker Break restarted with the new setting."
          failed="That didn't work, and the key file wasn't changed unless the details say so."
        />
      ) : null}
      <FormError error={run.error} />
    </div>
  );
}
