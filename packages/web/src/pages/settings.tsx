import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { BookOpen, LogOut, Wand2 } from "lucide-react";
import { useState } from "react";
import { AgentSetup } from "../components/agent-setup";
import { AutopilotChoices, AutopilotRow } from "../components/autopilot";
import { Backups } from "../components/backups";
import { BreachWatchFindings } from "../components/breach-watch";
import { BrowserSettings } from "../components/browser-settings";
import { CaptchaSettings } from "../components/captcha-settings";
import { ComputerSettings } from "../components/computer-settings";
import { FirstRunNotice } from "../components/first-run-notice";
import { BreachWatchSetup, DiscordSetup, SmsSetup } from "../components/integrations";
import { LettersSettings } from "../components/letters-settings";
import { Loading, Page } from "../components/page";
import { PasskeysCard } from "../components/passkeys-card";
import { PassphraseSettings } from "../components/passphrase-settings";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { FormError } from "../components/ui/form";
import { UpdatesSettings } from "../components/updates";
import { api, type SetupProgress, type Status, useApi } from "../lib/api";
import { endSession } from "../lib/query";
import { useSetupWizard } from "../lib/setup";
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

/** Discord, text messages and breach watch: the same forms as the setup guide. */
function Services() {
  const progress = useApi<SetupProgress>("/setup/progress");
  if (!progress.data) return <Loading error={progress.error} />;
  const p = progress.data;
  return (
    <>
      <Card id="discord" className="scroll-mt-8">
        <CardHeader>
          <CardTitle>Discord</CardTitle>
        </CardHeader>
        <CardContent>
          <DiscordSetup key={p.discord.channelId ?? ""} progress={p.discord} />
        </CardContent>
      </Card>
      <Card id="sms" className="scroll-mt-8">
        <CardHeader>
          <CardTitle>Text messages</CardTitle>
        </CardHeader>
        <CardContent>
          <SmsSetup key={p.sms.from ?? ""} progress={p.sms} />
        </CardContent>
      </Card>
      <Card id="breaches" className="scroll-mt-8">
        <CardHeader>
          <CardTitle>Breach watch</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex flex-col gap-6">
            <BreachWatchSetup progress={p.breachWatch} />
            <BreachWatchFindings />
          </div>
        </CardContent>
      </Card>
    </>
  );
}

export function SettingsPage() {
  const status = useApi<Status>("/status");
  const wizard = useSetupWizard();
  const signOut = useMutation({ mutationFn: () => api("/logout", { method: "POST" }), onSuccess: endSession });
  return (
    <Page
      title="Settings"
      actions={
        <Button variant="outline" onClick={() => wizard.open()}>
          <Wand2 aria-hidden /> Setup guide
        </Button>
      }
    >
      <Card id="updates" className="scroll-mt-8">
        <CardHeader>
          <CardTitle>Updates</CardTitle>
        </CardHeader>
        <CardContent>
          <UpdatesSettings />
        </CardContent>
      </Card>

      <Card id="run" className="scroll-mt-8">
        <CardHeader>
          <CardTitle>Running by itself</CardTitle>
          <CardDescription>The switch, and what it may do without asking.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          <AutopilotRow />
          <AutopilotChoices />
        </CardContent>
      </Card>

      <AgentSetup />

      <LettersSettings />

      <Services />

      <Card id="catalog" className="scroll-mt-8">
        <CardHeader>
          <CardTitle>Broker catalog</CardTitle>
          <CardDescription>
            The {status.data?.brokers ?? ""} sites agents search and opt out of. Add a site, have an agent draft one
            from its own opt-out page, or change how a site is handled. Your changes stay through updates.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button asChild variant="outline">
            <Link to="/catalog">
              <BookOpen aria-hidden /> Open the catalog
            </Link>
          </Button>
        </CardContent>
      </Card>

      <Card id="browser" className="scroll-mt-8">
        <CardHeader>
          <CardTitle>The agent's browser</CardTitle>
        </CardHeader>
        <CardContent>
          <BrowserSettings />
        </CardContent>
      </Card>

      <Card id="captcha" className="scroll-mt-8">
        <CardHeader>
          <CardTitle>CAPTCHAs</CardTitle>
        </CardHeader>
        <CardContent>
          <CaptchaSettings />
        </CardContent>
      </Card>

      <PasskeysCard />

      <Card>
        <CardHeader>
          <CardTitle>Theme</CardTitle>
          <CardDescription>Saved in this browser.</CardDescription>
        </CardHeader>
        <CardContent>
          <ThemePicker />
        </CardContent>
      </Card>

      <Card id="computer" className="scroll-mt-8">
        <CardHeader>
          <CardTitle>This computer</CardTitle>
        </CardHeader>
        <CardContent>
          <ComputerSettings />
        </CardContent>
      </Card>

      <Card id="backups" className="scroll-mt-8">
        <CardHeader>
          <CardTitle>Backups</CardTitle>
        </CardHeader>
        <CardContent>
          <Backups />
        </CardContent>
      </Card>

      <Card id="passphrase" className="scroll-mt-8">
        <CardHeader>
          <CardTitle>Passphrase (optional)</CardTitle>
        </CardHeader>
        <CardContent>
          <PassphraseSettings />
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
          <Button variant="outline" className="self-start" onClick={() => signOut.mutate(undefined)}>
            <LogOut aria-hidden /> Sign out
          </Button>
          <FormError error={signOut.error} />
        </CardContent>
      </Card>
    </Page>
  );
}
