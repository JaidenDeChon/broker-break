import { RotateCcw, ScrollText, Smartphone } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { type ApiError, api, type HelperJob, type HostSettings, useApi } from "../lib/api";
import { HelperJobView, HelperNote, useHelperJob } from "./helper-ui";
import { Loading } from "./page";
import { Button } from "./ui/button";
import { Checkbox, FormError, Input, Label, useFieldError } from "./ui/form";

/**
 * Settings > This computer: what lives in .env next to compose.yaml (phone
 * uploads, ports) and the troubleshooting buttons. The helper on the
 * computer makes each change and restarts what it touches.
 */
export function ComputerSettings() {
  const settings = useApi<HostSettings>("/host-settings");
  // One job at a time for the whole card, so its progress shows here and not on other cards.
  const { helper, job, run, ready } = useHelperJob("computer", (req: HostJob) =>
    req.kind === "apply"
      ? api<HelperJob>("/host-settings", { method: "PUT", body: req.change })
      : api<HelperJob>("/helper/jobs", { method: "POST", body: { action: req.kind } }),
  );
  if (!helper.data || !settings.data) return <Loading error={helper.error ?? settings.error} />;
  const props = { ready: ready && !run.isPending, run: run.mutate, error: run.error };
  return (
    <div className="flex flex-col gap-6">
      <HelperNote helper={helper.data} what="Changing these" />
      <p className="text-sm text-muted-foreground">
        Each change here restarts Broker Break, which takes under a minute; you'll sign in again.
      </p>
      <Phone settings={settings.data} {...props} />
      <Ports settings={settings.data} {...props} />
      <Troubleshooting {...props} />
      {job ? <JobView job={job} /> : null}
      {/* Port errors show beside the ports; the rest here. */}
      {run.error?.field ? null : <FormError error={run.error} />}
    </div>
  );
}

type HostJob = { kind: "apply"; change: Partial<HostSettings> } | { kind: "restart" | "logs" };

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

type JobProps = {
  ready: boolean;
  run: (req: HostJob, opts?: { onSuccess?: () => void }) => void;
  error: ApiError | null;
};

function Phone({ settings, ready, run }: { settings: HostSettings } & JobProps) {
  const uid = useId();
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
          disabled={!ready}
          onChange={(e) => run({ kind: "apply", change: { phone: e.target.checked } })}
        />
        <label htmlFor={`${uid}-phone`}>Allow adding an ID from a phone on this Wi-Fi</label>
      </div>
    </section>
  );
}

function Ports({ settings, ready, run, error }: { settings: HostSettings } & JobProps) {
  const uid = useId();
  const [dashboard, setDashboard] = useState(String(settings.dashboardPort));
  const [phone, setPhone] = useState(String(settings.phonePort));
  const [moving, setMoving] = useState<number | null>(null);
  const { invalid } = useFieldError(error);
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
          run(
            { kind: "apply", change: { dashboardPort: next, phonePort: Number(phone) } },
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
        <Button type="submit" variant="outline" disabled={!ready || !changed}>
          Change ports
        </Button>
      </form>
      {moving ? (
        <p className="text-sm" role="status">
          The dashboard is moving to http://localhost:{moving}. This page goes there by itself once it's ready.
        </p>
      ) : null}
      {error?.field ? <FormError error={error} /> : null}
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

function Troubleshooting({ ready, run }: JobProps) {
  const uid = useId();
  return (
    <section className="flex flex-col gap-2" aria-labelledby={`${uid}-h`}>
      <h3 id={`${uid}-h`} className="font-medium">
        Troubleshooting
      </h3>
      <p className="text-sm text-muted-foreground">
        If something seems stuck, restart Broker Break. The log shows what the app has been doing and any errors. It's
        kept free of people's details, but look before you share it.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={!ready} onClick={() => run({ kind: "restart" })}>
          <RotateCcw aria-hidden /> Restart Broker Break
        </Button>
        <Button variant="outline" disabled={!ready} onClick={() => run({ kind: "logs" })}>
          <ScrollText aria-hidden /> Show the recent log
        </Button>
      </div>
    </section>
  );
}
