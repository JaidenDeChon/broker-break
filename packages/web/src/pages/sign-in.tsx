import { useQueryClient } from "@tanstack/react-query";
import { KeyRound, Loader2, LockKeyhole } from "lucide-react";
import { type ComponentProps, type FormEvent, useEffect, useState } from "react";
import { Wordmark } from "../components/brand";
import { FirstRunNotice } from "../components/first-run-notice";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { FormError, Input, Label, useFieldError } from "../components/ui/form";
import { api, useChange } from "../lib/api";
import { passkeysWork, signInWithPasskey } from "../lib/passkeys";

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-screen animate-rise flex-col items-center justify-center gap-6 p-4">
      <Wordmark className="scale-125" />
      {children}
    </main>
  );
}

function PasswordForm({ path, label, minLength }: { path: "/login" | "/setup"; label: string; minLength?: number }) {
  const [password, setPassword] = useState("");
  const send = useChange((pw: string) => api(path, { method: "POST", body: { password: pw } }));
  const { errorId, invalid } = useFieldError(send.error);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    send.mutate(password);
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <Label htmlFor="password">{label}</Label>
      <Input
        id="password"
        {...invalid("password")}
        type="password"
        autoComplete={path === "/setup" ? "new-password" : "current-password"}
        minLength={minLength}
        required
        autoFocus
        value={password}
        onChange={(e) => setPassword(e.target.value)}
      />
      <FormError id={errorId} error={send.error} />
      <Button type="submit" disabled={send.isPending}>
        {path === "/setup" ? "Set password" : "Sign in"}
      </Button>
    </form>
  );
}

/** A recovery code box: 14 groups of 4, typed or pasted, shown as typed. */
function RecoveryCodeInput(props: ComponentProps<typeof Input>) {
  return <Input autoComplete="off" spellCheck={false} placeholder="XXXX-XXXX-…" {...props} className="font-mono" />;
}

function PasskeyButton() {
  const send = useChange(signInWithPasskey);
  return (
    <div className="flex flex-col gap-2">
      <Button type="button" variant="outline" disabled={send.isPending} onClick={() => send.mutate()}>
        <KeyRound aria-hidden /> Sign in with a passkey
      </Button>
      <FormError error={send.error} />
    </div>
  );
}

export function SignIn({ hasPasskeys }: { hasPasskeys: boolean }) {
  const passkey = hasPasskeys && passkeysWork();
  const [forgot, setForgot] = useState(false);
  if (forgot) return <ResetPassword onBack={() => setForgot(false)} />;
  return (
    <Centered>
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>Welcome back</CardTitle>
          <CardDescription>
            {passkey ? "Sign in with a passkey or the dashboard password." : "Sign in with the dashboard password."}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {passkey ? (
            <>
              <PasskeyButton />
              <p className="text-center text-xs text-muted-foreground">or use the password</p>
            </>
          ) : null}
          <PasswordForm path="/login" label="Password" />
          <Button type="button" variant="ghost" size="sm" onClick={() => setForgot(true)}>
            Forgot it? Use the recovery code
          </Button>
        </CardContent>
      </Card>
    </Centered>
  );
}

/**
 * A forgotten password: the recovery code (shown at install, and under
 * Settings > Backups) sets a new one and signs this browser in.
 */
function ResetPassword({ onBack }: { onBack: () => void }) {
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const send = useChange(() => api("/password/reset", { method: "POST", body: { recoveryCode: code, password } }));
  const { errorId, invalid } = useFieldError(send.error);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    send.mutate(undefined);
  };
  return (
    <Centered>
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>Set a new password</CardTitle>
          <CardDescription>
            Type this install's recovery code (from when Broker Break was installed, or from a password manager you
            saved it in) and a new dashboard password. Every other browser is signed out and every passkey is removed.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="flex flex-col gap-3">
            <Label htmlFor="recoveryCode">Recovery code</Label>
            <RecoveryCodeInput
              id="recoveryCode"
              {...invalid("recoveryCode")}
              required
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            <Label htmlFor="password">New password (at least 10 characters)</Label>
            <Input
              id="password"
              {...invalid("password")}
              type="password"
              autoComplete="new-password"
              minLength={10}
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <FormError id={errorId} error={send.error} />
            <Button type="submit" disabled={send.isPending}>
              {send.isPending ? "Checking…" : "Set password and sign in"}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={onBack}>
              Back to sign in
            </Button>
          </form>
        </CardContent>
      </Card>
    </Centered>
  );
}

/** First run: the notice, then a password for the dashboard. */
export function FirstRun() {
  const [read, setRead] = useState(false);
  return (
    <Centered>
      <Card className="w-full max-w-xl">
        <CardHeader>
          <CardTitle className="text-xl">{read ? "Choose a dashboard password" : "Before you start"}</CardTitle>
          {read ? (
            <CardDescription>
              At least 10 characters. It protects this page; you can change it later under Settings.
            </CardDescription>
          ) : null}
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {read ? (
            <PasswordForm path="/setup" label="New password" minLength={10} />
          ) : (
            <>
              <FirstRunNotice />
              <Button onClick={() => setRead(true)}>I understand, continue</Button>
            </>
          )}
        </CardContent>
      </Card>
    </Centered>
  );
}

/**
 * Passphrase mode, after every start: the key stays locked until the
 * passphrase is typed here. Then the dashboard starts and asks for its password.
 */
export function Unlock() {
  const client = useQueryClient();
  const [value, setValue] = useState("");
  const [useCode, setUseCode] = useState(false);
  const [starting, setStarting] = useState(false);
  const send = useChange((v: string) =>
    api("/unlock", { method: "POST", body: useCode ? { recoveryCode: v } : { passphrase: v } }),
  );
  const { errorId, invalid } = useFieldError(send.error);
  // Once unlocked, the dashboard takes this page's place within a few seconds.
  useEffect(() => {
    if (!starting) return;
    const timer = setInterval(() => void client.invalidateQueries({ queryKey: ["api", "/session"] }), 2000);
    return () => clearInterval(timer);
  }, [starting, client]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    send.mutate(value, { onSuccess: () => setStarting(true) });
  };
  const field = useCode ? "recoveryCode" : "passphrase";
  return (
    <Centered>
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <LockKeyhole aria-hidden className="size-5" /> Unlock Broker Break
          </CardTitle>
          <CardDescription>
            This install keeps its key locked with a passphrase, so after each start it needs the passphrase before
            anything runs.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {starting ? (
            <p className="flex items-center gap-2 text-sm" role="status">
              <Loader2 aria-hidden className="size-4 animate-spin" /> Unlocked. Starting the dashboard…
            </p>
          ) : null}
          {starting && useCode ? (
            <p className="mt-3 text-sm text-muted-foreground">
              Once you're signed in, set a new passphrase under Settings &gt; Passphrase, or this page will want the
              recovery code again after the next start.
            </p>
          ) : null}
          {starting ? null : (
            <form onSubmit={submit} className="flex flex-col gap-3">
              <Label htmlFor={field}>{useCode ? "Recovery code" : "Passphrase"}</Label>
              {useCode ? (
                <RecoveryCodeInput
                  id={field}
                  key={field}
                  {...invalid(field)}
                  required
                  autoFocus
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                />
              ) : (
                <Input
                  id={field}
                  key={field}
                  {...invalid(field)}
                  type="password"
                  autoComplete="current-password"
                  required
                  autoFocus
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                />
              )}
              <FormError id={errorId} error={send.error} />
              <Button type="submit" disabled={send.isPending}>
                {send.isPending ? "Checking…" : "Unlock"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setUseCode(!useCode);
                  setValue("");
                  send.reset();
                }}
              >
                {useCode ? "Use the passphrase" : "Forgot it? Use the recovery code"}
              </Button>
            </form>
          )}
        </CardContent>
      </Card>
    </Centered>
  );
}
