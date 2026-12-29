import { Link } from "@tanstack/react-router";
import { RotateCw } from "lucide-react";
import { EmailThreadLink } from "../components/email-link";
import { MonthlyProblem } from "../components/monthly";
import { Loading, Page } from "../components/page";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent } from "../components/ui/card";
import { FormError } from "../components/ui/form";
import { api, type Message, type Messages, type Monthly, useApi, useChange } from "../lib/api";
import { useAutopilot } from "../lib/autopilot";
import { CHANNEL_LABEL, CHANNEL_WAY, monthDay, monthName, PAUSED } from "../lib/monthly";
import { useNames } from "../lib/people";
import { dateTime } from "../lib/utils";

function MessageCard({ m, failing }: { m: Message; failing: boolean }) {
  const { personName } = useNames();
  const resend = useChange((taskId: string) => api(`/tasks/${taskId}/resend`, { method: "POST" }));
  const canResend = m.taskId && !m.taskDone && !m.superseded;
  return (
    <li>
      <Card>
        <CardContent className="flex flex-col gap-2 pt-4">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-medium">
              {m.month ? `Results for ${monthName(m.month)}` : personName(m.personId)}
            </span>
            <span className="text-muted-foreground">{dateTime(m.sentAt)}</span>
            {m.month ? <Badge>{CHANNEL_LABEL[m.channel]}</Badge> : null}
            {m.sent ? null : <Badge className="border-lane-needs text-lane-needs">Not sent</Badge>}
            {m.taskDone ? <Badge className="text-lane-removed border-lane-removed">Done</Badge> : null}
            {m.superseded ? <Badge>Sent again later</Badge> : null}
          </div>
          {/* The one still being tried can be sent now; an older one only says why it didn't go. */}
          {failing ? <MonthlyProblem /> : m.problem ? <p className="text-sm text-lane-needs">{m.problem}</p> : null}
          {/* Discord markdown is shown as plain text. */}
          <p className="whitespace-pre-wrap text-sm">{m.body?.replace(/\*\*/g, "")}</p>
          {m.reply ? (
            <blockquote className="border-l-2 pl-3 text-sm">
              <span className="text-muted-foreground">Reply, {dateTime(m.repliedAt)}: </span>
              {m.reply}
            </blockquote>
          ) : null}
          <div className="flex flex-wrap gap-2 empty:hidden">
            <EmailThreadLink personId={m.personId} broker={m.brokerSlug} label="Emails with this site" />
          </div>
          {canResend ? (
            <div>
              <Button size="sm" variant="outline" disabled={resend.isPending} onClick={() => resend.mutate(m.taskId!)}>
                <RotateCw aria-hidden /> Send again
              </Button>
              <FormError error={resend.error} />
            </div>
          ) : null}
        </CardContent>
      </Card>
    </li>
  );
}

/** Whether a monthly message is on, where it goes and when, with the way to change it. */
function MonthlyLine({ d }: { d: Monthly }) {
  const change = (
    <Link to="/settings" hash="run" className="text-primary underline">
      {d.channel ? "Change it in Settings" : "Turn it on in Settings"}
    </Link>
  );
  return (
    <Card>
      <CardContent className="flex flex-col gap-2 pt-4 text-sm">
        <p>
          {!d.channel
            ? "One message a month can say what was removed and what came back. It's off."
            : d.paused
              ? PAUSED[d.paused]
              : `Your results go out on the 1st ${CHANNEL_WAY[d.channel]}.${
                  d.next && !d.problem ? ` Next: ${monthDay(d.next.on)}, about ${monthName(d.next.month)}.` : ""
                }`}{" "}
          {change}.
        </p>
        {d.failedMonth ? null : <MonthlyProblem />}
      </CardContent>
    </Card>
  );
}

export function MessagesPage() {
  const data = useApi<Messages>("/messages");
  const monthly = useApi<Monthly>("/monthly").data;
  const { on } = useAutopilot();
  return (
    <Page
      title="Messages"
      intro="Your monthly results, and steps sent to you over Discord or text message with your replies."
    >
      {!data.data ? (
        <Loading error={data.error} />
      ) : (
        <>
          {monthly ? <MonthlyLine d={monthly} /> : null}
          {!data.data.discord && !data.data.sms ? (
            <Card>
              <CardContent className="pt-4 text-sm">
                {on
                  ? "Broker Break runs by itself, so there are no steps to send you. Discord and text messages can carry your monthly results, or a site's bot check to pass yourself if you turned that on. To set them up, follow"
                  : "Neither Discord nor text messages are set up, so steps wait on the Overview page instead. To get them as messages, follow"}{" "}
                <a
                  className="text-primary underline"
                  href="https://github.com/JaidenDeChon/broker-break/blob/main/docs/guide.md#discord-messages"
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  "Discord messages" in the user guide
                </a>
                .
              </CardContent>
            </Card>
          ) : null}
          {data.data.messages.length === 0 ? (
            <p className="text-muted-foreground">No messages yet.</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {data.data.messages.map((m) => (
                <MessageCard key={m.id} m={m} failing={m.month !== null && m.month === monthly?.failedMonth} />
              ))}
            </ul>
          )}
        </>
      )}
    </Page>
  );
}
