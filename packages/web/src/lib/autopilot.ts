import {
  type Autopilot,
  type AutopilotGap,
  api,
  type CaseView,
  type ListingStatus,
  type ReplyAction,
  type ReplyMeaning,
  type Setting,
  type Task,
  useApi,
  useChange,
} from "./api";
import { LANES, STATUS_LABEL } from "./lanes";

/** The one switch: whether it's on, and turning it on or off. */
export function useAutopilot() {
  const status = useApi<Autopilot>("/autopilot");
  const turn = useChange((on: boolean) => api<Autopilot>("/autopilot", { method: "PUT", body: { on } }));
  return {
    state: status.data?.state,
    on: status.data?.state === "on",
    people: status.data?.people ?? [],
    turn,
    error: status.error ?? turn.error,
  };
}

/** What the two stages that ask for something are called while nobody is asked for anything. */
const UNASKED = { needs_human: "Left alone", pending_approval: "Opt-out queued" };

const stages = (unasked: Partial<typeof UNASKED>) => ({
  lanes: LANES.map((l) => ({ ...l, title: (l.id === "needs" && unasked.needs_human) || (l.title as string) })),
  label: { ...STATUS_LABEL, ...unasked } satisfies Record<ListingStatus, string>,
});
const STAGES_ON = stages(UNASKED);
const STAGES_OFF = stages({});

/** The board's lanes and each status's words. While Broker Break runs by itself, nothing "needs you". */
export const stagesWhen = (on: boolean) => (on ? STAGES_ON : STAGES_OFF);
export const useStages = () => stagesWhen(useAutopilot().on);

/** Yes-or-no choices for the whole household, asked once. A person can have their own on their page. */
const CHOICE_KEYS = ["letters.share_details", "optout.send_id_without_asking", "captcha.ask_me"];

/** Settings, split into those choices and how often things run. */
export const splitSettings = (all: Setting[]) => ({
  choices: all.filter((s) => CHOICE_KEYS.includes(s.key)),
  schedule: all.filter((s) => !CHOICE_KEYS.includes(s.key)),
});

/** Said once, where the switch is: what someone still lacks, and what that leaves out. */
export const GAP_TEXT: Record<AutopilotGap, string> = {
  no_consent: "is paused, so nothing runs for them",
  no_inbox: "has no opt-out inbox, so no letters go out and no links are clicked",
  inbox_reads_only: "has an inbox that only reads, so no letters go out",
  inbox_problem: "has an inbox that couldn't be opened at the last check",
  sending_problem: "has an inbox that couldn't send its last letter",
};

type Tone = "found" | "submitted" | "removed" | "failed" | "reappeared";
const TONE: Record<Tone, string> = {
  found: "border-lane-found/50 text-lane-found",
  submitted: "border-lane-submitted/50 text-lane-submitted",
  removed: "border-lane-removed/50 text-lane-removed",
  failed: "border-lane-failed/50 text-lane-failed",
  reappeared: "border-lane-reappeared/50 text-lane-reappeared",
};

/** Where a request to a company stands: a word or two, its color, and a sentence on what it means. */
export const CASE_LABEL: Record<
  CaseView["state"] | NonNullable<CaseView["outcome"]>,
  { label: string; tone: Tone; says: string }
> = {
  waiting: { label: "Asked", tone: "submitted", says: "A letter went out. No answer yet." },
  received: { label: "They have it", tone: "submitted", says: "The company says it got the request." },
  answered: { label: "We answered", tone: "submitted", says: "The company wrote back, and Broker Break answered." },
  reminded: { label: "Reminded", tone: "submitted", says: "No answer in time, so a reminder went out." },
  final_notice: {
    label: "Final notice",
    tone: "submitted",
    says: "Still no answer, so a last letter went out that names the state's regulator.",
  },
  form: {
    label: "Filling in their form",
    tone: "submitted",
    says: "The company only takes requests on its own form. An agent fills it in.",
  },
  closed: { label: "Closed", tone: "removed", says: "This request is finished." },
  deleted: { label: "Deleted", tone: "removed", says: "The company says it deleted what it had." },
  opted_out: { label: "Opted out", tone: "removed", says: "The company says it stopped selling or showing it." },
  no_record: { label: "Nothing on file", tone: "removed", says: "The company says it has nothing about this person." },
  form_filed: {
    label: "Form sent",
    tone: "removed",
    says: "Their form took the request. The company gives no address to ask how it went.",
  },
  refused: { label: "Refused", tone: "failed", says: "The company said no, also after a second letter." },
  no_answer: {
    label: "No answer",
    tone: "failed",
    says: "The company never answered. It's asked again in half a year.",
  },
  unreachable: {
    label: "Can't be reached",
    tone: "failed",
    says: "None of the company's addresses or forms work. It's tried again in half a year.",
  },
};
export const caseLabel = (c: Pick<CaseView, "state" | "outcome">) => CASE_LABEL[c.outcome ?? c.state];
/** Whether a request ended with the company holding or selling nothing, as far as it says. */
export const isDone = (outcome: CaseView["outcome"]) => outcome !== null && CASE_LABEL[outcome].tone === "removed";
export const caseTone = (c: Pick<CaseView, "state" | "outcome">) => TONE[caseLabel(c).tone];

/** What a company's reply said, in a few words. */
export const MEANING_LABEL: Record<ReplyMeaning, string> = {
  done: "Says it's deleted",
  suppressed: "Says it's opted out",
  no_record: "Says it has nothing",
  received: "Got the request",
  wants_id: "Asks for an ID",
  wants_details: "Asks for more details",
  use_form: "Points to its form",
  click_link: "Asks to open a link",
  refused: "Refuses",
  moved: "Gives a new address",
  bounced: "Letter came back",
  unclear: "Unclear",
};

/** What Broker Break did about a reply. */
export const ACTION_LABEL: Record<ReplyAction, string> = {
  closed: "Request closed",
  noted: "Noted",
  answered: "Answered",
  gave_details: "Sent the details it asked for",
  sent_id: "Sent the redacted ID",
  filling_form: "An agent fills in the form",
  opening_link: "An agent opens the link",
  wrote_new_address: "Wrote to the new address",
  asked_about_rest: "Asked about the other addresses",
  unverified: "Left alone: the sender couldn't be verified",
  nothing: "Nothing to do",
};

/** The same words inside a sentence. */
export const meaningInText = (meaning: ReplyMeaning | null) => {
  const words = MEANING_LABEL[meaning ?? "unclear"];
  return words.charAt(0).toLowerCase() + words.slice(1);
};

/** Steps Broker Break settled itself instead of asking, newest first. */
export const settledSteps = (tasks: Task[]) =>
  tasks
    .filter((t) => t.decision === "auto")
    .sort((a, b) => (b.doneAt ?? b.createdAt).localeCompare(a.doneAt ?? a.createdAt));
