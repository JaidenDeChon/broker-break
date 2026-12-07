import { KeyRound } from "lucide-react";
import { type FormEvent, useState } from "react";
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
              At least 10 characters. It protects this page; you can change it later with pd dashboard password.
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
