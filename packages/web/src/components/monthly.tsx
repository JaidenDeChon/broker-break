import { Link } from "@tanstack/react-router";
import { ChevronRight, CircleAlert, CircleCheck, RotateCw, Send } from "lucide-react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { api, type Monthly, type MonthlyChannel, type MonthlyPreview, useApi, useChange, useReveal } from "../lib/api";
import { CHANNEL_LABEL, CHANNEL_WAY, monthName, nextWhen, PAUSED, plainText, useMonthly } from "../lib/monthly";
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
  const status = useMonthly();
  const saved = useReveal<{ email: string | null }>(status.data?.hasEmail ? "/monthly/email" : null);
  /** Picked here and not saved yet: email waits for its address. */
  const [picked, setPicked] = useState<MonthlyChannel | null>(null);
  const [email, setEmail] = useState("");
  const savedEmail = saved.data?.email ?? "";
  useEffect(() => setEmail(savedEmail), [savedEmail]);
  const save = useChange((body: { channel: MonthlyChannel | null; email?: string }) =>
    api<Monthly>("/monthly", { method: "PUT", body: { ...body, timeZone: timeZone() } }),
  );
  /** `unsaved`: another address is typed by then, and the test goes to the saved one. */
  const test = useChange((_: { unsaved: boolean }) => api("/monthly/test", { method: "POST" }));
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
    if (save.isPending) return;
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
  const says = save.isPending
    ? "Saving..."
    : [save.isSuccess && !picked ? "Saved." : null, whatHappens(d, picked)].filter(Boolean).join(" ");
  const reasons = channel ? [] : whyNotListed(d);
  return (
    <div className="flex flex-col gap-3 border-b pb-4">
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
          {...invalid("channel", reasons.length ? `${uid}-help ${uid}-reasons` : `${uid}-help`)}
          className="w-80 max-w-full"
          // While it's being saved, the new one shows.
          value={(save.isPending ? save.variables.channel : channel) ?? OFF}
          busy={save.isPending}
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
      {reasons.length ? (
        <p id={`${uid}-reasons`} className="text-sm text-muted-foreground">
          {reasons.join(" ")}
        </p>
      ) : null}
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
            <Button type="submit" size="sm" variant="outline" className="h-9" busy={save.isPending}>
              Save
            </Button>
          </div>
          <p id={`${uid}-email-help`} className="text-xs text-muted-foreground">
            An address you read. It's sent from an opt-out inbox, and no site ever sees it.
          </p>
        </form>
      ) : null}
      <FormError id={errorId} error={save.error ?? saved.error} />
      <div className={says || live ? "flex flex-wrap items-center gap-3" : "sr-only"}>
        {/* Always there, so a screen reader hears each change that's saved. */}
        <p className={says ? "text-sm" : "sr-only"} role="status">
          {says}
        </p>
        {live ? (
          <>
            <Button
              size="sm"
              variant="outline"
              busy={test.isPending}
              onClick={() => test.mutate({ unsaved: live === "email" && email.trim() !== savedEmail })}
            >
              <Send aria-hidden /> Send a test
            </Button>
            <span className="text-sm" aria-live="polite">
              {test.isPending ? "Sending..." : test.isSuccess ? testSent(test.variables.unsaved) : null}
            </span>
          </>
        ) : null}
      </div>
      <FormError error={test.error} />
      <MonthlyProblem />
      {live ? <Preview channel={live} /> : null}
    </div>
  );
}

const testSent = (unsaved: boolean) =>
  unsaved ? "✓ Sent to the saved address. Save the new one to test it." : "✓ Sent. Check that it arrived.";

/** Why a place can't be picked yet. Email needs an inbox; the others are extras, so they're only mentioned. */
function whyNotListed(d: Monthly): string[] {
  const later = CHANNELS.filter((c) => c !== "email" && d.notReady[c]).map((c) => CHANNEL_WAY[c]);
  return [
    ...(d.notReady.email ? [d.notReady.email] : []),
    ...(later.length ? [`Once set up in Settings, it can also go out ${later.join(" or ")}.`] : []),
  ];
}

/** What the choice comes to, in a line: when the next one goes, or what it still takes. Null while there's nothing to say. */
function whatHappens(d: Monthly, picked: MonthlyChannel | null): string | null {
  if (picked) {
    return d.channel
      ? `It's still set to go out ${CHANNEL_WAY[d.channel]} until you save an address.`
      : "It's not on yet. Add an address and save it.";
  }
  if (!d.channel) return null;
  if (d.paused) return PAUSED[d.paused];
  // What's wrong, or that it's going out, is said below.
  if (!d.next || d.problem || d.sending) return null;
  return `The next one goes out ${CHANNEL_WAY[d.channel]} ${nextWhen(d.next)}, about ${monthName(d.next.month)}.`;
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

/**
 * A monthly message that didn't go, or can't, with the reason, and what comes
 * of trying it again. Nothing while all is well.
 */
export function MonthlyProblem({ boxed = false }: { boxed?: boolean }) {
  const d = useMonthly().data;
  const retry = useChange((_month: string) => api<Monthly>("/monthly/retry", { method: "POST" }));
  const box = useRef<HTMLDivElement>(null);
  /** The month that failed while this was open: it's followed until it goes, whoever sends it. */
  const [month, setMonth] = useState<string | null>(null);
  if (d?.failedMonth && d.failedMonth !== month) setMonth(d.failedMonth);

  const sending = month !== null && (retry.isPending || d?.sending === month);
  const sent = month !== null && !sending && d?.lastSent?.month === month ? d.lastSent : null;
  const failing = !sending && d?.problem && !d.paused ? d : null;
  const shown = sending || sent || failing;
  // The button goes once the message is out. The keyboard's place stays here, unless it has moved on.
  const went = sent !== null;
  useEffect(() => {
    if (went && document.activeElement === document.body) box.current?.focus({ preventScroll: true });
  }, [went]);

  const Icon = sent ? CircleCheck : CircleAlert;
  return (
    <div
      ref={box}
      tabIndex={-1}
      className={
        shown
          ? cn("flex flex-wrap items-start gap-3 text-sm", boxed && "rounded-xl border bg-card px-4 py-3 shadow-xs")
          : "sr-only"
      }
    >
      {shown ? (
        <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", sent ? "text-lane-removed" : "text-lane-needs")} />
      ) : null}
      <p className="min-w-0 flex-1 basis-64">
        {/* Always there, so a screen reader hears each change. */}
        <span role="status">
          {sending ? (
            `Sending your monthly results for ${monthName(month)}...`
          ) : sent ? (
            `Your monthly results for ${monthName(sent.month)} went out. ${sent.problem ?? ""}`
          ) : failing ? (
            <Problem d={failing} again={retry.isSuccess && retry.variables === failing.failedMonth} />
          ) : null}
        </span>{" "}
        {failing && boxed ? (
          <Link to="/settings" hash="run" className="text-primary underline">
            Change where it goes
          </Link>
        ) : null}
      </p>
      {sending || failing?.failedMonth ? (
        <Button size="sm" variant="outline" busy={sending} onClick={() => month && retry.mutate(month)}>
          <RotateCw aria-hidden /> Try now
        </Button>
      ) : null}
      {failing ? <FormError error={retry.error} /> : null}
    </div>
  );
}

/** `again`: it was just tried here, so the same reason still says something new. */
function Problem({ d, again }: { d: Monthly; again: boolean }) {
  return (
    <>
      <span className="font-medium">
        {d.failedMonth
          ? `Your monthly results for ${monthName(d.failedMonth)} ${again ? "still didn't" : "didn't"} go out.`
          : "Your monthly results can't go out."}
      </span>{" "}
      {d.problem} {d.failedMonth ? "It's tried again by itself every few hours." : null}
    </>
  );
}
