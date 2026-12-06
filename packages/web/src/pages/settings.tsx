import { useMutation } from "@tanstack/react-query";
import { Download, LogOut } from "lucide-react";
import { useState } from "react";
import { AgentSetup } from "../components/agent-setup";
import { FirstRunNotice } from "../components/first-run-notice";
import { Page } from "../components/page";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { FormError } from "../components/ui/form";
import { api, type Status, useApi } from "../lib/api";
import { endSession } from "../lib/query";
import { applyTheme, currentTheme, THEMES, type ThemeId } from "../lib/themes";
import { cn } from "../lib/utils";

function ThemePicker() {
  const [theme, setTheme] = useState<ThemeId>(currentTheme());
  return (
    <fieldset className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
      <legend className="sr-only">Theme</legend>
      {THEMES.map((t) => (
        <label
          key={t.id}
          data-theme={t.id}
          className={cn(
            "flex cursor-pointer items-start gap-2 rounded-xl border bg-background p-3 text-foreground shadow-xs transition-shadow hover:shadow-sm",
            theme === t.id && "outline-2 outline-ring",
          )}
        >
          <input
            type="radio"
            name="theme"
            value={t.id}
            checked={theme === t.id}
            onChange={() => {
              setTheme(t.id);
              applyTheme(t.id, true);
            }}
            className="mt-1 accent-primary"
          />
          <span className="flex flex-col">
            <span className="font-medium">{t.name}</span>
            <span className="text-sm text-muted-foreground">{t.note}</span>
            {/* A peek at the theme: its brand gradient, a card and two lane colors. */}
            <span className="mt-2 flex gap-1.5" aria-hidden>
              <span className="h-3 w-8 rounded-full bg-brand" />
              <span className="h-3 w-5 rounded-full border bg-card" />
              <span className="h-3 w-3 rounded-full bg-lane-found" />
              <span className="h-3 w-3 rounded-full bg-lane-removed" />
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

export function SettingsPage() {
  const status = useApi<Status>("/status");
  const signOut = useMutation({ mutationFn: () => api("/logout", { method: "POST" }), onSuccess: endSession });
  return (
    <Page title="Settings">
      <AgentSetup />

      <Card>
        <CardHeader>
          <CardTitle>Theme</CardTitle>
          <CardDescription>Saved in this browser.</CardDescription>
        </CardHeader>
        <CardContent>
          <ThemePicker />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Export a backup</CardTitle>
          <CardDescription>
            One encrypted file with everything: people, listings, history and screenshots. Restoring it needs this
            install's key file or its recovery code, so keep those somewhere separate from the backup.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button asChild>
            <a href="/api/backup" download>
              <Download aria-hidden /> Download backup
            </a>
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Before you start</CardTitle>
          <CardDescription>The notice from setup, kept here.</CardDescription>
        </CardHeader>
        <CardContent>
          <FirstRunNotice />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>About this install</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3 text-sm">
          {status.data ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
              <dt className="text-muted-foreground">Sites in the catalog</dt>
              <dd>{status.data.brokers}</dd>
              <dt className="text-muted-foreground">Vault</dt>
              <dd className="font-mono text-xs">{status.data.vaultId}</dd>
              <dt className="text-muted-foreground">Data folder</dt>
              <dd className="font-mono text-xs">{status.data.dataDir}</dd>
            </dl>
          ) : null}
          <p>The dashboard password is changed with pd dashboard password, which signs out every browser.</p>
          <Button variant="outline" className="self-start" onClick={() => signOut.mutate(undefined)}>
            <LogOut aria-hidden /> Sign out
          </Button>
          <FormError error={signOut.error} />
        </CardContent>
      </Card>
    </Page>
  );
}
