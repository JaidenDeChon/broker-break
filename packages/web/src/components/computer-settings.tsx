import { RotateCcw, ScrollText, Smartphone } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { api, type HelperJob, type HostSettings, useApi, useChange } from "../lib/api";
import { HelperJobView, helperBusy, NeedsHelper, useHelper } from "./helper-ui";
import { Loading } from "./page";
import { Button } from "./ui/button";
import { Checkbox, FormError, Input, Label, useFieldError } from "./ui/form";

/**
 * Settings > This computer: what lives in .env next to compose.yaml (phone
 * uploads, ports) and the troubleshooting buttons. The helper on the
 * computer makes each change and restarts what it touches.
 */
export function ComputerSettings() {
  const helper = useHelper();
  const settings = useApi<HostSettings>("/host-settings");
  // The job this card asked for, so its progress shows here and not on other cards.
  const [mine, setMine] = useState<string | null>(null);
  if (!helper.data || !settings.data) return <Loading error={helper.error ?? settings.error} />;
  const job = helper.data.job?.id === mine ? helper.data.job : null;
  const ready = helper.data.connected && !helperBusy(helper.data.job);
  return (
    <div className="flex flex-col gap-6">
      {helper.data.connected ? null : <NeedsHelper what="Changing these" />}
      <Phone settings={settings.data} ready={ready} onJob={setMine} />
      <Ports settings={settings.data} ready={ready} onJob={setMine} />
      <Troubleshooting ready={ready} onJob={setMine} />
      {job ? <JobView job={job} /> : null}
    </div>
  );
}

function JobView({ job }: { job: HelperJob }) {
  const what =
    job.action === "logs" ? "Getting the log" : job.action === "restart" ? "Restarting Broker Break" : "Applying";
  return (
    <HelperJobView
      job={job}
      showLog={job.action === "logs"}
      working={(step) => `${what}${step ? `: ${step}` : ""}…`}
      done={job.action === "logs" ? "Here's the recent log." : job.action === "restart" ? "Restarted." : "Done."}
      failed="That didn't work. The details below say why."
    />
  );
}

type JobProps = { ready: boolean; onJob: (id: string) => void };

function useApply(onJob: (id: string) => void) {
  return useChange((change: Partial<HostSettings>) =>
    api<HelperJob>("/host-settings", { method: "PUT", body: change }).then((j) => {
      onJob(j.id);
      return j;
    }),
  );
}

function Phone({ settings, ready, onJob }: { settings: HostSettings } & JobProps) {
  const uid = useId();
  const apply = useApply(onJob);
  return (
    <section className="flex flex-col gap-2" aria-labelledby={`${uid}-h`}>
      <h3 id={`${uid}-h`} className="flex items-center gap-2 font-medium">
        <Smartphone aria-hidden className="size-4" /> Add an ID from a phone
      </h3>
      <p className="text-sm text-muted-foreground">
        A person's page can show a QR code, so the redacted ID photo can be taken with a phone on the same Wi-Fi. While
        the code is on screen (ten minutes at most), the app accepts that one photo from your network. Off, the photo is
        added from this computer instead.
      </p>
      <div className="flex items-start gap-2 text-sm">
        <Checkbox
          id={`${uid}-phone`}
          className="mt-1"
          checked={settings.phone}
          disabled={!ready || apply.isPending}
          onChange={(e) => apply.mutate({ phone: e.target.checked })}
        />
        <label htmlFor={`${uid}-phone`}>Allow adding an ID from a phone on this Wi-Fi</label>
      </div>
      <FormError error={apply.error} />
    </section>
  );
}

function Ports({ settings, ready, onJob }: { settings: HostSettings } & JobProps) {
  const uid = useId();
  const [dashboard, setDashboard] = useState(String(settings.dashboardPort));
  const [phone, setPhone] = useState(String(settings.phonePort));
  const [moving, setMoving] = useState<number | null>(null);
  const apply = useApply(onJob);
  const { invalid } = useFieldError(apply.error);
  const changed = Number(dashboard) !== settings.dashboardPort || Number(phone) !== settings.phonePort;
  useMovedDashboard(moving);
  return (
    <section className="flex flex-col gap-2" aria-labelledby={`${uid}-h`}>
      <h3 id={`${uid}-h`} className="font-medium">
        Ports
      </h3>
      <p className="text-sm text-muted-foreground">
        Only change these if another program on this computer already uses them (Broker Break then doesn't start, or the
        phone link doesn't open). The dashboard stays reachable from this computer only.
      </p>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const next = Number(dashboard);
          apply.mutate(
            { dashboardPort: next, phonePort: Number(phone) },
            { onSuccess: () => next !== settings.dashboardPort && setMoving(next) },
          );
        }}
      >
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${uid}-dash`}>Dashboard</Label>
          <Input
            id={`${uid}-dash`}
            inputMode="numeric"
            className="w-28"
            value={dashboard}
            onChange={(e) => setDashboard(e.target.value)}
            {...invalid("dashboardPort")}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${uid}-phone-port`}>Phone link</Label>
          <Input
            id={`${uid}-phone-port`}
            inputMode="numeric"
            className="w-28"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            {...invalid("phonePort")}
          />
        </div>
        <Button type="submit" variant="outline" disabled={!ready || !changed || apply.isPending}>
          Change ports
        </Button>
      </form>
      {moving ? (
        <p className="text-sm" role="status">
          The dashboard is moving to http://localhost:{moving}. This page goes there by itself once it's ready.
        </p>
      ) : null}
      <FormError error={apply.error} />
    </section>
  );
}

/** After the dashboard's port changes, this page's address stops answering: go to the new one once it does. */
function useMovedDashboard(port: number | null) {
  useEffect(() => {
    if (!port) return;
    const url = `${window.location.protocol}//${window.location.hostname}:${port}`;
    const timer = setInterval(() => {
      // Another port is another origin: an opaque answer still means it's up.
      fetch(`${url}/api/session`, { mode: "no-cors" }).then(
        () => window.location.assign(`${url}/settings#computer`),
        () => undefined,
      );
    }, 3000);
    return () => clearInterval(timer);
  }, [port]);
}

function Troubleshooting({ ready, onJob }: JobProps) {
  const uid = useId();
  const run = useChange((action: "restart" | "logs") =>
    api<HelperJob>("/helper/jobs", { method: "POST", body: { action } }).then((j) => {
      onJob(j.id);
      return j;
    }),
  );
  return (
    <section className="flex flex-col gap-2" aria-labelledby={`${uid}-h`}>
      <h3 id={`${uid}-h`} className="font-medium">
        Troubleshooting
      </h3>
      <p className="text-sm text-muted-foreground">
        If something seems stuck, restart Broker Break (you'll sign in again). The log shows what the app has been doing
        and any errors. It's kept free of people's details, but look before you share it.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={!ready || run.isPending} onClick={() => run.mutate("restart")}>
          <RotateCcw aria-hidden /> Restart Broker Break
        </Button>
        <Button variant="outline" disabled={!ready || run.isPending} onClick={() => run.mutate("logs")}>
          <ScrollText aria-hidden /> Show the recent log
        </Button>
      </div>
      <FormError error={run.error} />
    </section>
  );
}
