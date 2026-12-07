import { KeyRound, Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";
import { api, type Passkey, useApi, useChange } from "../lib/api";
import { addPasskey, deviceName, passkeysWork } from "../lib/passkeys";
import { dateTime } from "../lib/utils";
import { Button } from "./ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card";
import { FormError, Input, Label, useFieldError } from "./ui/form";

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

/** Settings: passkeys beside the password, which always keeps working. */
export function PasskeysCard() {
  const list = useApi<Passkey[]>("/passkeys");
  const remove = useChange((id: string) => api(`/passkeys/${encodeURIComponent(id)}`, { method: "DELETE" }));
  const [adding, setAdding] = useState(false);
  const here = location.hostname;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Signing in</CardTitle>
        <CardDescription>
          Sign in with a passkey (your fingerprint, face or device PIN) instead of typing the password. The password
          always still works. It's changed with pd dashboard password, which signs out every browser and removes every
          passkey.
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
