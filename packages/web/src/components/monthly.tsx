import { Link } from "@tanstack/react-router";
import { ChevronRight, CircleAlert, RotateCw, Send } from "lucide-react";
import { type FormEvent, useEffect, useId, useState } from "react";
import { api, type Monthly, type MonthlyChannel, type MonthlyPreview, useApi, useChange, useReveal } from "../lib/api";
import { CHANNEL_LABEL, monthDay, monthName, PAUSED, plainText } from "../lib/monthly";
import { cn } from "../lib/utils";
import { Loading } from "./page";
import { Button } from "./ui/button";
import { FormError, Input, Label, Select, useFieldError } from "./ui/form";

/**
 * The monthly results message: where it goes, picked once, and what's in its
 * way when it can't go out. The message itself is on the Messages page.
 */

const OFF = "off";
const CHANNELS = Object.keys(CHANNEL_LABEL) as MonthlyChannel[];
const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export function MonthlyChoice() {
  const uid = useId();
  const status = useApi<Monthly>("/monthly");
  const saved = useReveal<{ email: string | null }>(status.data?.hasEmail ? "/monthly/email" : null);
  /** Picked here and not saved yet: email waits for its address. */
  const [picked, setPicked] = useState<MonthlyChannel | null>(null);
  const [email, setEmail] = useState("");
  const savedEmail = saved.data?.email ?? "";
  useEffect(() => setEmail(savedEmail), [savedEmail]);
  const save = useChange((body: { channel: MonthlyChannel | null; email?: string }) =>
    api<Monthly>("/monthly", { method: "PUT", body: { ...body, timeZone: timeZone() } }),
  );
  const test = useChange(() => api("/monthly/test", { method: "POST" }));
  const { errorId, invalid } = useFieldError(save.error);
  const d = status.data;
  if (!d) return <Loading error={status.error} />;

  const channel = picked ?? d.channel;
  const pick = (value: string) => {
    test.reset();
    save.reset();
    const next = value === OFF ? null : (value as MonthlyChannel);
    if (next === "email" && !d.hasEmail) {
      setPicked(next);
      return;
    }
    setPicked(null);
    save.mutate({ channel: next });
  };
  const saveEmail = (e: FormEvent) => {
    e.preventDefault();
    test.reset();
    save.mutate(
      { channel: "email", email: email.trim() },
      // A reveal isn't refetched on its own. Before anything was saved there's none yet: it loads once there is.
      {
        onSuccess: () => {
          setPicked(null);
          if (d.hasEmail) void saved.refetch();
        },
      },
    );
  };
  /** The saved channel, while it's also the one picked here. */
  const live = channel === d.channel ? d.channel : null;
  return (
    <div className="flex flex-col gap-3 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <Label htmlFor={`${uid}-channel`}>Send me the results once a month</Label>
          <p id={`${uid}-help`} className="text-sm text-muted-foreground">
            One message on the 1st: what was removed, what came back, and that Broker Break is still running. It never
            asks for anything.
          </p>
        </div>
        <Select
          id={`${uid}-channel`}
          {...invalid("channel", `${uid}-help`)}
          className="w-80 max-w-full"
          value={channel ?? OFF}
          disabled={save.isPending}
          onChange={(e) => pick(e.target.value)}
        >
          <option value={OFF}>Don't send one</option>
          {CHANNELS.map((c) => (
            // The one in use stays listed as it is: what's wrong with it is said below.
            <option key={c} value={c} disabled={Boolean(d.notReady[c]) && c !== d.channel}>
              {CHANNEL_LABEL[c]}
              {d.notReady[c] ? " (not set up)" : ""}
            </option>
          ))}
        </Select>
      </div>
      {!channel && d.notReady.email ? <p className="text-sm text-muted-foreground">{d.notReady.email}</p> : null}
      {channel === "email" ? (
        <form onSubmit={saveEmail} className="flex flex-col gap-1">
          <Label htmlFor={`${uid}-email`}>Email it to</Label>
          <div className="flex flex-wrap gap-2">
            <Input
              id={`${uid}-email`}
              {...invalid("email", `${uid}-email-help`)}
              type="email"
              autoComplete="email"
              required
              className="max-w-sm"
              placeholder="jane@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <Button
              type="submit"
              size="sm"
              variant="outline"
              className="h-9"
              disabled={save.isPending || !email.trim() || (Boolean(live) && email.trim() === savedEmail)}
            >
              Save
            </Button>
          </div>
          <p id={`${uid}-email-help`} className="text-xs text-muted-foreground">
            An address you read. It's sent from an opt-out inbox, and no site ever sees it.
          </p>
        </form>
      ) : null}
      <FormError id={errorId} error={save.error ?? saved.error} />
      {live ? (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm empty:hidden" role="status">
              {d.paused
                ? PAUSED[d.paused]
                : d.next && !d.problem
                  ? `The next one goes out on ${monthDay(d.next.on)}, about ${monthName(d.next.month)}.`
                  : null}
            </p>
            <Button size="sm" variant="outline" disabled={test.isPending} onClick={() => test.mutate(undefined)}>
              <Send aria-hidden /> Send a test
            </Button>
            <span className="text-sm" aria-live="polite">
              {test.isPending ? "Sending..." : test.isSuccess ? "✓ Sent. Check that it arrived." : null}
            </span>
          </div>
          <FormError error={test.error} />
          <MonthlyProblem />
          <Preview channel={live} />
        </>
      ) : null}
    </div>
  );
}

/** The message as it would read if the month ended today. */
function Preview({ channel }: { channel: MonthlyChannel }) {
  const [open, setOpen] = useState(false);
  const preview = useApi<MonthlyPreview>(
    open ? `/monthly/preview?channel=${channel}&tz=${encodeURIComponent(timeZone())}` : null,
  );
  return (
    <details className="group text-sm" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="flex cursor-pointer list-none items-center gap-1 font-medium">
        <ChevronRight aria-hidden className="size-4 transition-transform duration-300 group-open:rotate-90" />
        What it would say today
      </summary>
      {preview.data ? (
        <div className="mt-3 flex flex-col gap-3 rounded-xl border bg-muted/30 p-4">
          {channel === "email" ? <p className="font-medium">{preview.data.subject}</p> : null}
          <p className="whitespace-pre-wrap break-words">{plainText(preview.data.text)}</p>
        </div>
      ) : (
        <Loading error={preview.error} />
      )}
    </details>
  );
}

/** A monthly message that didn't go, or can't, with the reason. Nothing while all is well. */
export function MonthlyProblem({ boxed = false }: { boxed?: boolean }) {
  const status = useApi<Monthly>("/monthly");
  const retry = useChange(() => api<Monthly>("/monthly/retry", { method: "POST" }));
  const d = status.data;
  const shown = d?.problem && !d.paused ? d : null;
  return (
    // Always there, so a screen reader hears the problem when it turns up.
    <div role="status" className="contents">
      {shown ? (
        <div
          className={cn(
            "flex flex-wrap items-start gap-3 text-sm",
            boxed && "rounded-xl border bg-card px-4 py-3 shadow-xs",
          )}
        >
          <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-lane-needs" />
          <p className="min-w-0 flex-1 basis-64">
            <span className="font-medium">
              {shown.failedMonth
                ? `Your monthly results for ${monthName(shown.failedMonth)} didn't go out.`
                : "Your monthly results can't go out."}
            </span>{" "}
            {shown.problem} {shown.failedMonth ? "It's tried again by itself every few hours. " : null}
            {boxed ? (
              <Link to="/settings" hash="run" className="text-primary underline">
                Change where it goes
              </Link>
            ) : null}
          </p>
          {shown.failedMonth ? (
            <Button size="sm" variant="outline" disabled={retry.isPending} onClick={() => retry.mutate(undefined)}>
              <RotateCw aria-hidden /> Try now
            </Button>
          ) : null}
          <FormError error={retry.error} />
        </div>
      ) : null}
    </div>
  );
}
