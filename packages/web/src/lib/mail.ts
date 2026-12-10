import { type MailSummary, useApi } from "./api";

/** The Email page's ?thread= value: a person and a site. */
export const threadKey = (personId: string, broker: string) => `${personId}:${broker}`;

/** Which person and site pairs have email, so cards elsewhere can link to the thread. */
export function useMailThreads() {
  const summary = useApi<MailSummary>("/mail/summary");
  const keys = new Set((summary.data?.threads ?? []).map((t) => `${t.personId}|${t.broker}`));
  return {
    unread: summary.data?.unread ?? 0,
    has: (personId: string | null | undefined, broker: string | null | undefined) =>
      Boolean(personId && broker && keys.has(`${personId}|${broker}`)),
  };
}
