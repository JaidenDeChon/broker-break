import { Link } from "@tanstack/react-router";
import { Download, Trash2 } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { api, useApi, useChange } from "../lib/api";
import { cn } from "../lib/utils";
import { SavedProfile } from "./captcha-settings";
import { NeedsHelper } from "./helper-ui";
import { Loading } from "./page";
import { Button } from "./ui/button";
import { Checkbox, FormError } from "./ui/form";

type Engine = "chromium" | "camoufox";
type BrowserInfo = {
  engine: Engine;
  using: Engine;
  host: { on: boolean; helper: boolean; os: "mac" | "windows" | "linux" | null; connected: boolean };
  watchAds: boolean;
  /** Minutes with nothing happening before a run is ended, and the most Chrome on the computer may stay open. */
  limits: { stuckMinutes: number; hostMinutes: number };
  camoufox: {
    available: boolean;
    version: string | null;
    installed: boolean;
    job: {
      state: "working" | "failed";
      progress?: { phase: "downloading" | "checking" | "unpacking"; done: number; total: number };
      message?: string;
    } | null;
  };
};

const CHOICES: { id: Engine; name: string; note: string }[] = [
  {
    id: "chromium",
    name: "Chromium",
    note: "Comes with Broker Break. In our tests on people-search sites it got the real page on 41 of 44 visits.",
  },
  {
    id: "camoufox",
    name: "Camoufox",
    note: "A version of Firefox made to get past bot checks. It got the real page on 38 of 44 visits, and some sites that turn Chromium away let it in. It's a separate download of about 650 MB.",
  },
];

/**
 * Settings > The agent's browser: which browser runs use, Camoufox's
 * download, and the cookies the browser keeps.
 */
export function BrowserSettings() {
  const uid = useId();
  const working = (d?: BrowserInfo) => d?.camoufox.job?.state === "working";
  const [downloading, setDownloading] = useState(false);
  // Often enough for the download's progress bar while there is one.
  const info = useApi<BrowserInfo>("/browser", { refetchInterval: downloading ? 2_000 : 30_000 });
  const nowWorking = working(info.data);
  if (nowWorking !== downloading) setDownloading(nowWorking);
  const choose = useChange((engine: Engine) => api("/browser", { method: "PUT", body: { engine } }));
  const download = useChange(async () => {
    await api("/browser/camoufox", { method: "POST" });
    setDownloading(true);
  });
  const remove = useChange(() => api("/browser/camoufox", { method: "DELETE" }));
  if (!info.data) return <Loading error={info.error} />;
  const { engine, using, camoufox } = info.data;
  const ready = (id: Engine) => id === "chromium" || camoufox.installed;
  return (
    <div className="flex flex-col gap-5">
      <p className="text-sm">
        Sites that list people try to tell people from programs, and some turn the agent away. Each browser below gets
        past more of them than an ordinary automated one. If a site keeps blocking one, try the other: when you switch,
        the sites that blocked the agent are searched again on its next run.
      </p>
      <p className="text-sm">
        Whichever browser runs, it turns down every site's request to show notifications or to use your location, camera
        or microphone, and the agent never allows one. The agent also never gives a site an email address to see its
        results. A site that asks for one is marked as stopped by its email wall, and you get its search links to look
        by hand.
      </p>
      <fieldset className="grid gap-2 sm:grid-cols-2">
        <legend className="sr-only">The agent's browser</legend>
        {CHOICES.map((c) => (
          <div
            key={c.id}
            className={cn(
              "flex flex-col gap-2 rounded-xl border bg-background p-3 shadow-xs",
              engine === c.id && "outline-2 outline-ring",
            )}
          >
            <label className={cn("flex items-start gap-2", ready(c.id) && "cursor-pointer")}>
              <input
                type="radio"
                name={`${uid}-engine`}
                value={c.id}
                checked={engine === c.id}
                disabled={!ready(c.id) || choose.isPending}
                onChange={() => choose.mutate(c.id)}
                className="mt-1 accent-primary"
              />
              <span className="flex flex-col gap-2">
                <span className="font-medium">
                  {c.name}
                  {using === c.id ? (
                    <span className="ml-2 text-sm font-normal text-muted-foreground">In use</span>
                  ) : null}
                </span>
                <span className="text-sm text-muted-foreground">{c.note}</span>
              </span>
            </label>
            {c.id === "camoufox" ? (
              <div className="pl-6">
                <CamoufoxDownload
                  info={info.data}
                  busy={download.isPending || remove.isPending || working(info.data)}
                  onDownload={() => download.mutate(undefined)}
                  onRemove={() => remove.mutate(undefined)}
                />
              </div>
            ) : null}
          </div>
        ))}
      </fieldset>
      <FormError error={choose.error ?? download.error ?? remove.error} />
      <HostBrowser host={info.data.host} limits={info.data.limits} />
      <AdWalls watchAds={info.data.watchAds} />
      <SavedProfile />
    </div>
  );
}

/**
 * "Use Chrome on my computer": runs drive Google Chrome on the computer
 * Broker Break runs on, through the helper, instead of a browser in Docker.
 */
function HostBrowser({ host, limits }: Pick<BrowserInfo, "host" | "limits">) {
  const toggle = useChange((onHost: boolean) => api("/browser/host", { method: "PUT", body: { onHost } }));
  // Turning it off always works; turning it on needs a helper that can do it.
  const canTurnOn = host.on || host.helper;
  return (
    <Choice
      title="Use Chrome on my computer"
      checked={host.on}
      disabled={!canTurnOn || toggle.isPending}
      onChange={toggle.mutate}
      error={toggle.error}
      help={`Each run opens Google Chrome on this computer and works in it, so sites see an ordinary Chrome on an ordinary computer rather than a browser in Docker. Chrome keeps its own profile for Broker Break, apart from your everyday one. Its window closes by itself when the run ends, or once nothing has happened for ${limits.stuckMinutes} minutes, and never stays open longer than ${limits.hostMinutes}. You can close it at any time, which ends the run. If Chrome can't open, the run uses the browser above.`}
    >
      {!canTurnOn ? (
        <div className="pl-6">
          {!host.connected ? (
            <NeedsHelper what="Using Chrome on your computer" />
          ) : host.os === "linux" ? (
            <p className="text-sm text-muted-foreground">
              This works with Docker Desktop on a Mac or Windows PC, where Broker Break can reach Chrome.
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">
              This needs the newer Broker Break helper.{" "}
              <Link to="/settings" hash="updates" className="text-primary underline">
                Update once under Settings &gt; Updates
              </Link>{" "}
              and it comes with it.
            </p>
          )}
        </div>
      ) : (
        <p className="pl-6 text-sm text-muted-foreground">
          Needs Google Chrome installed, and this computer awake while runs happen.
        </p>
      )}
    </Choice>
  );
}

/** Whether the agent may watch an ad that a site won't show its results without. */
function AdWalls({ watchAds }: { watchAds: boolean }) {
  const toggle = useChange((value: boolean) => api("/settings/agent.watch_ads", { method: "PUT", body: { value } }));
  return (
    <Choice
      title="Watch an ad when a site insists"
      checked={watchAds}
      disabled={toggle.isPending}
      onChange={toggle.mutate}
      error={toggle.error}
      help={`The agent's browser hides boxes like "View a short ad to unlock this page" by itself, each time one comes up. Some sites still keep their results back. On: the agent watches one ad there and carries on. Off: it never watches one, and treats the site like any other that turned it away.`}
    />
  );
}

/** A yes-or-no choice about the agent's browser, in a box of its own. */
function Choice(props: {
  title: string;
  help: string;
  checked: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
  error: Error | null;
  children?: ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-2 rounded-xl border bg-background p-3 shadow-xs">
      <div className="flex items-start gap-2">
        <Checkbox
          id={id}
          className="mt-1"
          checked={props.checked}
          disabled={props.disabled}
          onChange={(e) => props.onChange(e.target.checked)}
          aria-labelledby={`${id}-title`}
          aria-describedby={`${id}-help`}
        />
        <label htmlFor={id} className="flex flex-col gap-2">
          <span id={`${id}-title`} className="font-medium">
            {props.title}
          </span>
          <span id={`${id}-help`} className="text-sm text-muted-foreground">
            {props.help}
          </span>
        </label>
      </div>
      {props.children}
      <FormError error={props.error} />
    </div>
  );
}

const PHASES = { downloading: "Downloading", checking: "Checking the download", unpacking: "Unpacking" } as const;

function CamoufoxDownload(props: { info: BrowserInfo; busy: boolean; onDownload: () => void; onRemove: () => void }) {
  const { camoufox, engine } = props.info;
  const [confirming, setConfirming] = useState(false);
  if (!camoufox.available) {
    return <span className="text-sm">Camoufox has no version for this computer.</span>;
  }
  const job = camoufox.job;
  if (job?.state === "working") {
    const p = job.progress;
    const share = p?.total ? Math.min(p.done / p.total, 1) : 0;
    const mb = (n: number) => Math.round(n / 1_000_000);
    return (
      <span className="flex flex-col gap-1.5" role="status">
        <span className="text-sm">
          {p ? PHASES[p.phase] : "Starting the download"}
          {p?.phase === "downloading" && p.total ? `: ${mb(p.done)} of ${mb(p.total)} MB` : "…"}
        </span>
        <span
          className="block h-2 overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-label="Camoufox download"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(share * 100)}
        >
          <span
            className="block h-full rounded-full bg-brand transition-[width]"
            style={{ width: `${share * 100}%` }}
          />
        </span>
        <span className="text-sm text-muted-foreground">You can leave this page; it keeps going.</span>
      </span>
    );
  }
  if (camoufox.installed) {
    if (confirming) {
      return (
        <span className="flex flex-col gap-2" role="alert">
          <span className="text-sm">
            Remove Camoufox? It frees about 1.2 GB. {engine === "camoufox" ? "The agent goes back to Chromium. " : ""}
            You can download it again later.
          </span>
          <span className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={props.busy}
              onClick={() => {
                setConfirming(false);
                props.onRemove();
              }}
            >
              <Trash2 aria-hidden /> Remove it
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setConfirming(false)}>
              Keep it
            </Button>
          </span>
        </span>
      );
    }
    return (
      <span className="flex flex-wrap items-center gap-2">
        <span className="text-sm">Downloaded (version {camoufox.version}).</span>
        <Button type="button" size="sm" variant="ghost" disabled={props.busy} onClick={() => setConfirming(true)}>
          <Trash2 aria-hidden /> Remove
        </Button>
      </span>
    );
  }
  return (
    <span className="flex flex-col gap-1.5">
      {job?.state === "failed" ? (
        <span className="text-sm text-destructive" role="alert">
          {job.message}
        </span>
      ) : engine === "camoufox" ? (
        // Chosen, but this version of Broker Break needs a newer Camoufox; runs use Chromium till then.
        <span className="text-sm" role="status">
          Broker Break was updated and needs a newer Camoufox. Until it's downloaded, the agent uses Chromium.
        </span>
      ) : null}
      <span>
        <Button type="button" size="sm" disabled={props.busy} onClick={props.onDownload}>
          <Download aria-hidden /> {job?.state === "failed" ? "Try again" : "Download Camoufox"}
        </Button>
      </span>
    </span>
  );
}
