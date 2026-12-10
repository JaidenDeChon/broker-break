import { CheckCircle2, Copy, Download, Eye, EyeOff, Loader2, Upload } from "lucide-react";
import { useId, useState } from "react";
import { api, useChange } from "../lib/api";
import { Button } from "./ui/button";
import { Checkbox, FormError, Input, Label } from "./ui/form";

/**
 * Settings > Backups: download one, or put one back. Restoring replaces
 * everything with the backup (what's here now is kept aside in the data
 * folder), then the app restarts on it.
 */
export function Backups() {
  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-2" aria-label="Download a backup">
        <p className="text-sm text-muted-foreground">
          One encrypted file with everything: people, listings, history and screenshots. Opening it needs this install's
          key, or its recovery code on another computer, so keep the code somewhere separate from the backup.
        </p>
        <Button asChild className="self-start">
          <a href="/api/backup" download>
            <Download aria-hidden /> Download backup
          </a>
        </Button>
      </section>
      <RecoveryCode />
      <Restore />
    </div>
  );
}

/** The recovery code, after the dashboard password is typed again. */
function RecoveryCode() {
  const uid = useId();
  const [password, setPassword] = useState("");
  const [copied, setCopied] = useState(false);
  const show = useChange((pw: string) =>
    api<{ recoveryCode: string }>("/recovery-code", { method: "POST", body: { password: pw } }),
  );
  const code = show.data?.recoveryCode;
  return (
    <section className="flex flex-col gap-3" aria-labelledby={`${uid}-h`}>
      <h3 id={`${uid}-h`} className="font-medium">
        Recovery code
      </h3>
      <p className="text-sm text-muted-foreground">
        The code rebuilds this install's key if its key file is lost, and opens its backups on another computer. Keep it
        in a password manager, away from the backups. Showing it is noted in the activity log.
      </p>
      {code ? (
        <div className="flex flex-col gap-2">
          <p className="break-all rounded-md border bg-muted p-3 font-mono text-sm">{code}</p>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void navigator.clipboard.writeText(code).then(() => setCopied(true))}
            >
              <Copy aria-hidden /> {copied ? "Copied" : "Copy"}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                show.reset();
                setCopied(false);
              }}
            >
              <EyeOff aria-hidden /> Hide
            </Button>
          </div>
        </div>
      ) : (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            show.mutate(password, { onSuccess: () => setPassword("") });
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${uid}-pw`}>Dashboard password</Label>
            <Input
              id={`${uid}-pw`}
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          <Button type="submit" variant="outline" disabled={!password || show.isPending}>
            <Eye aria-hidden /> Show recovery code
          </Button>
        </form>
      )}
      <FormError error={show.error} />
    </section>
  );
}

type Restored = { restored: number; kept: string };

function Restore() {
  const uid = useId();
  const [file, setFile] = useState<File | null>(null);
  const [sure, setSure] = useState(false);
  const [back, setBack] = useState<"waiting" | "back" | "slow">("waiting");
  const restore = useChange((f: File) => api<Restored>("/backup/restore", { method: "POST", body: f }));

  const waitForRestart = async () => {
    // The app restarts on the restored data; the restored password signs in.
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const ok = await fetch("/api/session").then(
        (r) => r.ok,
        () => false,
      );
      if (ok) {
        setBack("back");
        return;
      }
    }
    setBack("slow");
  };

  if (restore.data) {
    return (
      <section className="flex flex-col gap-2 rounded-lg border p-3" aria-live="polite">
        {back === "back" ? (
          <>
            <p className="flex items-center gap-2 font-medium">
              <CheckCircle2 aria-hidden className="size-5 text-lane-removed" /> Restored.
            </p>
            <p className="text-sm text-muted-foreground">
              Sign in with the dashboard password you had when the backup was made. What was here before is kept in the
              data folder as {restore.data.kept}.
            </p>
            <Button className="self-start" onClick={() => window.location.assign("/")}>
              Go to sign in
            </Button>
          </>
        ) : back === "slow" ? (
          <>
            <p className="font-medium">Restored, but Broker Break hasn't come back yet.</p>
            <p className="text-sm text-muted-foreground">
              If this install uses a passphrase, it's waiting for it: double-click Install Broker Break in the Broker
              Break folder and type it there. Otherwise give it another minute, then reload this page.
            </p>
            <Button className="self-start" variant="outline" onClick={() => window.location.assign("/")}>
              Reload
            </Button>
          </>
        ) : (
          <p className="flex items-center gap-2 font-medium">
            <Loader2 aria-hidden className="size-5 animate-spin" /> Restored {restore.data.restored} files. Broker Break
            is restarting on them…
          </p>
        )}
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-3" aria-labelledby={`${uid}-h`}>
      <h3 id={`${uid}-h`} className="font-medium">
        Restore a backup
      </h3>
      <p className="text-sm text-muted-foreground">
        Puts this install back the way it was when the backup was made: people, listings, settings and the dashboard
        password. Anything newer is replaced; what's here now is kept aside in the data folder, not deleted. On a new
        computer, install Broker Break with the old computer's recovery code first (the installer asks), then restore
        here.
      </p>
      <label htmlFor={`${uid}-file`} className="flex flex-col gap-1.5 text-sm font-medium">
        Backup file (.bbbackup)
        <input
          id={`${uid}-file`}
          type="file"
          accept=".bbbackup,application/octet-stream"
          className="text-sm file:mr-3 file:rounded-md file:border file:bg-background file:px-3 file:py-1.5 file:text-sm"
          onChange={(e) => {
            setFile(e.target.files?.[0] ?? null);
            restore.reset();
          }}
        />
      </label>
      {file ? (
        <div className="flex items-start gap-2 text-sm">
          <Checkbox id={`${uid}-sure`} className="mt-1" checked={sure} onChange={(e) => setSure(e.target.checked)} />
          <label htmlFor={`${uid}-sure`}>
            Replace everything here with {file.name}. The app restarts, and you sign in with the backup's password.
          </label>
        </div>
      ) : null}
      <Button
        variant="destructive"
        className="self-start"
        disabled={!file || !sure || restore.isPending}
        onClick={() => file && restore.mutate(file, { onSuccess: () => void waitForRestart() })}
      >
        {restore.isPending ? <Loader2 aria-hidden className="animate-spin" /> : <Upload aria-hidden />} Restore
      </Button>
      <FormError error={restore.error} />
    </section>
  );
}
