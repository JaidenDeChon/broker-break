import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CheckCircle2, Download, FolderOpen, MousePointerClick, RefreshCw, ShieldCheck, XCircle } from "lucide-react";
import { useState } from "react";
import { api, type HelperJob, type HelperStatus, type Updates, useApi, useChange } from "../lib/api";
import { HelperJobView, helperBusy, helperInRun, jobError, useHelper } from "./helper-ui";
import { guessOs, HostStep, MacOpenAnyway, OS_NAMES, type Os, WindowsRunAnyway } from "./host-steps";
import { Out } from "./integrations";
import { Loading } from "./page";
import { Button } from "./ui/button";
import { FormError } from "./ui/form";
import { Segmented } from "./ui/segmented";

/** The same as core's SETUP_NAME: the file the server sends. */
const SETUP_NAME = "Set up Broker Break helper";
const day = (iso: string) => (iso ? new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" }) : "");

/**
 * Settings > Updates: which version this is, what's new on GitHub, and an
 * Update button. The app runs in Docker and can't rebuild itself, so the
 * button asks the Broker Break helper on this computer (set up once by the
 * installer, or from here for older installs) to do it.
 */
export function UpdatesSettings() {
  const helper = useHelper();
  if (!helper.data) return <Loading error={helper.error} />;
  const h = helper.data;
  return (
    <div className="flex flex-col gap-5">
      <Version lastUpdate={h.job?.action === "update" ? h.job : null} />
      {h.job && h.job.action === "update" ? (
        <HelperJobView
          job={h.job}
          working={(step) => `Updating: ${step ?? "starting"}…`}
          done="Updated."
          failed={
            jobError(h.job.log)
              ? `The update didn't finish: ${jobError(h.job.log)} Nothing was lost.`
              : "The update didn't finish. Nothing was lost; the details below say what stopped it."
          }
        />
      ) : null}
      {h.connected ? <UpdateButton helper={h} /> : <HelperSetup again={h.setUp} />}
    </div>
  );
}

function Version({ lastUpdate }: { lastUpdate: HelperJob | null }) {
  const client = useQueryClient();
  const updates = useApi<Updates>("/updates");
  // "Check again" asks GitHub now, once; everything else uses the server's hourly answer.
  const [checking, setChecking] = useState(false);
  const checkAgain = async () => {
    setChecking(true);
    try {
      client.setQueryData(["api", "/updates"], await api<Updates>("/updates?refresh=1"));
    } finally {
      setChecking(false);
    }
  };
  if (!updates.data) return <Loading error={updates.error} />;
  const { installed, update, error } = updates.data;
  const behind = update?.behind;
  const newer = Boolean(update && installed && update.latest.sha !== installed);
  return (
    <section className="flex flex-col gap-3" aria-label="Version">
      <p className="flex flex-wrap items-center gap-2 text-sm">
        {behind === 0 ? (
          <>
            <CheckCircle2 aria-hidden className="size-5 text-lane-removed" />
            <span className="font-medium">You have the newest version.</span>
          </>
        ) : behind ? (
          <span className="font-medium">
            A newer version is ready, with {behind} {behind === 1 ? "change" : "changes"}.
          </span>
        ) : newer ? (
          <span className="font-medium">A newer version is ready, with many changes.</span>
        ) : update && !installed ? (
          <span className="font-medium">
            This install doesn't know which version it is (it's from before updates were in the dashboard). Updating
            once fixes that.
          </span>
        ) : null}
        <span className="text-muted-foreground">
          {installed ? `This is version ${installed.slice(0, 7)}.` : ""}
          {update ? ` The newest is from ${day(update.latest.date)}.` : ""}
        </span>
      </p>
      {lastUpdate?.state === "done" &&
      newer &&
      update &&
      Date.parse(update.latest.date) < Date.parse(lastUpdate.finishedAt ?? "") ? (
        // The helper said it worked, yet this isn't the newest version: say so rather than look updated.
        <p className="text-sm text-destructive" role="alert">
          The last update finished, but this is still version {installed?.slice(0, 7)}, not the newest. The details of
          that update are below; updating again, or Check again first, usually settles it.
        </p>
      ) : null}
      {error ? (
        <p className="text-sm text-destructive" role="alert">
          Couldn't check GitHub for a newer version: {error}
        </p>
      ) : null}
      {update && update.changes.length > 0 ? (
        <details className="text-sm">
          <summary className="cursor-pointer font-medium">What's new</summary>
          <ul className="mt-2 flex flex-col gap-1 pl-5">
            {update.changes.map((c) => (
              <li key={c.url} className="list-disc">
                <a href={c.url} target="_blank" rel="noreferrer noopener" className="text-primary underline">
                  {c.title}
                </a>{" "}
                <span className="text-muted-foreground">{day(c.date)}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      <Button variant="ghost" size="sm" className="self-start" disabled={checking} onClick={() => void checkAgain()}>
        <RefreshCw aria-hidden className={checking ? "animate-spin" : undefined} /> Check again
      </Button>
    </section>
  );
}

function UpdateButton({ helper }: { helper: HelperStatus }) {
  const update = useChange(() => api("/helper/jobs", { method: "POST", body: { action: "update" } }));
  if (helperBusy(helper.job)) {
    return helperInRun(helper) ? (
      <p className="text-sm text-muted-foreground">
        {helper.job?.action === "browser"
          ? "The helper has Chrome open for a run on this computer."
          : "The helper is running the agent on this computer."}{" "}
        Update comes back when the run ends.
      </p>
    ) : null;
  }
  return (
    <div className="flex flex-col gap-2">
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <CheckCircle2 aria-hidden className="size-4 text-lane-removed" />
        The helper on this computer is running, so updating is one click.
      </p>
      <Button className="self-start" onClick={() => update.mutate(undefined)} disabled={update.isPending}>
        <Download aria-hidden /> Update now
      </Button>
      <p className="text-xs text-muted-foreground">
        It downloads the newest version, rebuilds and restarts, which takes a few minutes. Your people, listings,
        settings and key stay as they are. The dashboard goes away for a moment while it restarts, then asks you to sign
        in again.
      </p>
      <FormError error={update.error} />
    </div>
  );
}

/** The one-time setup, for installs from before the helper (or where it stopped). */
function HelperSetup({ again }: { again: boolean }) {
  const [os, setOs] = useState<Os>(guessOs);
  const file = os === "windows" ? `${SETUP_NAME}.bat` : os === "mac" ? `${SETUP_NAME}.command` : `${SETUP_NAME}.sh`;
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm">
        {again
          ? "The helper on the computer Broker Break runs on isn't answering. It starts when someone logs in to that computer; if they have, set it up again:"
          : "Updating needs a small helper on the computer Broker Break runs on, because the app can't change that computer itself. Set it up once, and from then on updates are a button here."}
      </p>
      <Segmented<Os>
        label="That computer"
        value={os}
        onChange={setOs}
        className="self-start"
        options={[
          { id: "mac", label: OS_NAMES.mac },
          { id: "windows", label: OS_NAMES.windows },
          { id: "linux", label: OS_NAMES.linux },
        ]}
      />
      <ol className="flex flex-col gap-4">
        <HostStep n={1} icon={<Download aria-hidden />} title="Download the setup file">
          <Button asChild className="self-start">
            <a href={`/api/helper/setup/${os}`} download>
              <Download aria-hidden /> Download for {OS_NAMES[os]}
            </a>
          </Button>
          <p className="text-sm text-muted-foreground">
            Do this on the computer Broker Break runs on, with Docker running.
          </p>
        </HostStep>
        <HostStep n={2} icon={<FolderOpen aria-hidden />} title="Open it">
          <p className="text-sm text-muted-foreground">
            {os === "mac"
              ? `In your Downloads folder, double-click ${SETUP_NAME}.zip if it's still zipped, then double-click ${file}.`
              : os === "windows"
                ? `In your Downloads folder, double-click ${file}.`
                : `Unzip ${SETUP_NAME}.zip and run ${file} (double-click it, or open it in a terminal).`}
          </p>
        </HostStep>
        {os !== "linux" ? (
          <HostStep n={3} icon={<ShieldCheck aria-hidden />} title="Allow it, the first time only">
            {os === "mac" ? <MacOpenAnyway name={file} /> : <WindowsRunAnyway name={file} />}
          </HostStep>
        ) : null}
        <HostStep n={os === "linux" ? 3 : 4} icon={<MousePointerClick aria-hidden />} title="Let it run">
          <p className="text-sm text-muted-foreground">
            A window shows it updating Broker Break, which takes a few minutes. When it says Done, you can close it.
            This card turns green by itself once the helper is running. It's in the{" "}
            <Out href="https://github.com/JaidenDeChon/broker-break/blob/main/scripts/helper.sh">open-source code</Out>{" "}
            if you'd like to see what it does.
          </p>
        </HostStep>
      </ol>
    </div>
  );
}

/**
 * On every page, while the last update failed: the update runs on the
 * computer, out of sight, so its failure has to come to wherever you are.
 * Hidden for that update once dismissed; a new update brings it back if it fails.
 */
export function UpdateFailedNotice() {
  const helper = useApi<HelperStatus>("/helper", { refetchInterval: 60_000 });
  const job = helper.data?.job;
  const key = "broker-break:update-failed-seen";
  const [seen, setSeen] = useState(() => localStorage.getItem(key));
  if (job?.action !== "update" || job.state !== "failed" || seen === job.id) return null;
  const why = jobError(job.log);
  return (
    <div className="mx-auto w-full max-w-7xl px-4 pt-4 md:px-8">
      <div
        role="alert"
        className="flex flex-wrap items-start gap-3 rounded-xl border border-destructive/50 bg-card px-4 py-3 text-sm shadow-xs"
      >
        <XCircle aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
        <span className="min-w-0 flex-1 basis-64">
          <span className="font-medium">The last update didn't finish, so you're still on the older version.</span>{" "}
          {why ?? "Settings > Updates shows what stopped it."}
        </span>
        <span className="flex gap-2">
          <Button asChild size="sm" variant="outline">
            <Link to="/settings" hash="updates">
              See details
            </Link>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              localStorage.setItem(key, job.id);
              setSeen(job.id);
            }}
          >
            Dismiss
          </Button>
        </span>
      </div>
    </div>
  );
}
