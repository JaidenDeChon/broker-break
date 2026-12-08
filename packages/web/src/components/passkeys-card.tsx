import { KeyRound, Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";
import { api, type Passkey, useApi, useChange } from "../lib/api";
import { addPasskey, deviceName, passkeysWork } from "../lib/passkeys";
import { dateTime } from "../lib/utils";
import { Button } from "./ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card";
import { Checkbox, FormError, Input, Label, useFieldError } from "./ui/form";

function AddPasskey({ onDone }: { onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [name, setName] = useState(deviceName);
  const add = useChange(() => addPasskey(password, name));
  const { errorId, invalid } = useFieldError(add.error);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    add.mutate(undefined, { onSuccess: onDone });
  };
  return (
    <form onSubmit={submit} className="flex max-w-sm flex-col gap-3 rounded-xl border p-4">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="passkey-password">Dashboard password</Label>
        <Input
          id="passkey-password"
          {...invalid("password", "passkey-password-help")}
          type="password"
          autoComplete="current-password"
          required
          autoFocus
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <p id="passkey-password-help" className="text-xs text-muted-foreground">
          Asked again so only you can add a way in.
        </p>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="passkey-name">Name</Label>
        <Input id="passkey-name" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <FormError id={errorId} error={add.error} />
      <div className="flex gap-2">
        <Button type="submit" disabled={add.isPending}>
          {add.isPending ? "Waiting for your device…" : "Continue"}
        </Button>
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** The current password and a new one, twice. Other browsers are signed out; this one stays in. */
function ChangePassword({ onDone }: { onDone: (changed: boolean) => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  // Said once the second field is left (or on submit), not while it's being typed.
  const [checked, setChecked] = useState(false);
  const [removePasskeys, setRemovePasskeys] = useState(false);
  const change = useChange(() =>
    api("/password", { method: "POST", body: { current, password: next, removePasskeys } }),
  );
  const mismatch = checked && again !== next;
  const { errorId, invalid } = useFieldError(change.error);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setChecked(true);
        if (again === next) change.mutate(undefined, { onSuccess: () => onDone(true) });
      }}
      className="flex max-w-sm flex-col gap-3 rounded-xl border p-4"
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="pw-current">Current password</Label>
        <Input
          id="pw-current"
          {...invalid("current")}
          type="password"
          autoComplete="current-password"
          required
          autoFocus
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="pw-new">New password</Label>
        <Input
          id="pw-new"
          {...invalid("password", "pw-new-help")}
          type="password"
          autoComplete="new-password"
          required
          value={next}
          onChange={(e) => setNext(e.target.value)}
        />
        <p id="pw-new-help" className="text-xs text-muted-foreground">
          At least 10 characters. Other browsers are signed out.
        </p>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="pw-again">New password again</Label>
        <Input
          id="pw-again"
          aria-invalid={mismatch || undefined}
          aria-describedby={mismatch ? "pw-again-error" : undefined}
          type="password"
          autoComplete="new-password"
          required
          value={again}
          onChange={(e) => setAgain(e.target.value)}
          onBlur={() => setChecked(again !== "")}
        />
        {mismatch ? (
          <p id="pw-again-error" role="alert" className="text-sm text-destructive">
            The two new passwords don't match.
          </p>
        ) : null}
      </div>
      <Label className="flex items-start gap-2 font-normal">
        <Checkbox className="mt-0.5" checked={removePasskeys} onChange={(e) => setRemovePasskeys(e.target.checked)} />
        Remove every passkey too, if someone else may have learned the password
      </Label>
      <FormError id={errorId} error={change.error} />
      <div className="flex gap-2">
        <Button type="submit" disabled={change.isPending || mismatch}>
          Change password
        </Button>
        <Button type="button" variant="ghost" onClick={() => onDone(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** Settings: the password, and passkeys beside it (the password always keeps working). */
export function PasskeysCard() {
  const list = useApi<Passkey[]>("/passkeys");
  const remove = useChange((id: string) => api(`/passkeys/${encodeURIComponent(id)}`, { method: "DELETE" }));
  const [adding, setAdding] = useState(false);
  const [changing, setChanging] = useState(false);
  const [changed, setChanged] = useState(false);
  const here = location.hostname;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Signing in</CardTitle>
        <CardDescription>
          Sign in with a passkey (your fingerprint, face or device PIN) instead of typing the password. The password
          always still works. Change it here with the current one. If it's forgotten, pd dashboard password sets a new
          one, which signs out every browser and removes every passkey.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 text-sm">
        {list.data?.length ? (
          <ul className="flex flex-col divide-y rounded-xl border">
            {list.data.map((p) => (
              <li key={p.id} className="flex items-center gap-3 p-3">
                <KeyRound aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="font-medium">{p.name}</span>
                  <span className="text-xs text-muted-foreground">
                    Added {dateTime(p.createdAt)} ·{" "}
                    {p.lastUsedAt ? `last used ${dateTime(p.lastUsedAt)}` : "not used yet"}
                    {p.rpId !== here ? ` · works at ${p.rpId} only` : ""}
                  </span>
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Remove ${p.name}`}
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(p.id)}
                >
                  <Trash2 aria-hidden />
                </Button>
              </li>
            ))}
          </ul>
        ) : list.data ? (
          <p className="text-muted-foreground">No passkeys yet.</p>
        ) : null}
        <FormError error={list.error ?? remove.error} />
        {changing ? (
          <ChangePassword
            onDone={(done) => {
              setChanging(false);
              setChanged(done);
            }}
          />
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="outline"
              onClick={() => {
                setChanged(false);
                setChanging(true);
              }}
            >
              Change password
            </Button>
            {changed ? <span role="status">Password changed.</span> : null}
          </div>
        )}
        {!passkeysWork() ? (
          <p className="text-muted-foreground">This browser can't use passkeys.</p>
        ) : adding ? (
          <AddPasskey onDone={() => setAdding(false)} />
        ) : (
          <Button variant="outline" className="self-start" onClick={() => setAdding(true)}>
            <KeyRound aria-hidden /> Add a passkey
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
