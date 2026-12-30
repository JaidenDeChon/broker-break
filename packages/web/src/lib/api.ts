import type * as core from "@broker-break/core";
import {
  keepPreviousData,
  type Query,
  type QueryKey,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

/**
 * The dashboard's API client. Response types come straight from the core
 * functions behind each route, so the two can't drift apart.
 */

type Out<F extends (...args: never[]) => unknown> = ReturnType<F>;

export type Session = {
  signedIn: boolean;
  needsPassword: boolean;
  hasPasskeys: boolean;
  /** Passphrase mode, after a start: only the Unlock page answers until it's typed. */
  locked?: boolean;
};
/** A passkey as GET /api/passkeys lists it (the server's PasskeyInfo). */
export type Passkey = { id: string; name: string; rpId: string; createdAt: string; lastUsedAt: string | null };
export type AgentProvider = core.AgentProvider;
export type AgentInfo = Out<typeof core.describeAgent>;
export type AgentTest = Awaited<Out<typeof core.testAgent>>;
export type Status = Out<typeof core.status> & {
  schedulerLastTick: string | null;
  agent: AgentInfo["current"];
  currentRun: Out<typeof core.currentRun>;
};
/** The scheduler's tick, as GET /api/scheduler/check gives it (the server's CheckState). */
export type CheckState = {
  /** When the tick in progress started, or null. */
  runningSince: string | null;
  last: {
    startedAt: string;
    finishedAt: string;
    outcome: { kind: "ran" | "idle" | "problem"; message: string; reason?: "connection_paused" };
    /** Parts of the check that failed while the rest went on. */
    problems?: string[];
  } | null;
};
export type RunSummary = core.RunSummary;
export type RunDetail = core.RunDetail;
export type RunStep = core.RunStep;
export type RunStatus = core.RunStatus;
export type JobStatus = core.JobStatus;
export type PersonCard = Out<typeof core.householdOverview>[number];
export type Trend = Out<typeof core.exposureTrend>;
export type Stats = Out<typeof core.dashboardStats>;
export type TokenReport = core.TokenReport;
export type UsageRange = core.UsageRange;
export type Person = Out<typeof core.listPeople>[number];
export type PersonDetail = Out<typeof core.getPerson>;
export type Listing = Out<typeof core.listListings>[number];
export type ListingDetail = Out<typeof core.listingDetail>;
export type Broker = Out<typeof core.listBrokers>[number];
export type Jurisdiction = Out<typeof core.listJurisdictions>[number];
export type CatalogSite = Out<typeof core.catalogList>[number];
export type CatalogChoices = typeof core.CATALOG_CHOICES;
export type Catalog = { sites: CatalogSite[]; choices: CatalogChoices };
export type CatalogEntry = Out<typeof core.catalogEntry> | Out<typeof core.catalogNewSite>;
export type Task = Out<typeof core.listTasks>[number];
export type Message = Out<typeof core.listMessages>[number];
export type Messages = { discord: boolean; sms: boolean; messages: Message[] };
export type MailPage = { mailboxes: Out<typeof core.mailboxes>; threads: Out<typeof core.listMailThreads> };
/** The inbox form's own data: where the inbox is and how it's signed in, never its password. */
export type Inbox = Out<typeof core.getInbox>;
export type InboxSummary = NonNullable<Inbox["mailbox"]>;
export type MailSignIn = Out<typeof core.mailSignIn> & { providers: Out<typeof core.mailProviders> };
export type AddressChoice = Out<typeof core.addressChoice>;
export type MailThreadSummary = MailPage["threads"][number];
export type ReplyMeaning = core.ReplyMeaning;
export type ReplyAction = core.ReplyAction;
export type MailThread = Out<typeof core.getMailThread>;
export type MailSummary = { threads: Out<typeof core.mailThreadKeys>; unread: number };
export type Setting = Out<typeof core.listUserSettings>[number];
export type ActivityEvent = Out<typeof core.recentActivity>[number];
export type FreezeRow = Out<typeof core.freezeStatus>[number];
export type PersonReport = Out<typeof core.personReport>;
export type SetupProgress = Out<typeof core.setupProgress>;
export type Autopilot = Out<typeof core.autopilotStatus>;
export type AutopilotGap = core.AutopilotGap;
export type CaseView = core.CaseView;
export type Cases = { cases: CaseView[]; counts: Out<typeof core.caseCounts> };
export type CaseDetail = Out<typeof core.getCase>;
export type Complaint = Out<typeof core.complaintFor>;
export type Company = Out<typeof core.listCompanies>[number];
export type Companies = Out<typeof core.companyListState> & { companies: Company[]; lettersPerDay: number };
export type CompanyChoice = core.CompanyChoice;
export type CompanyKind = core.CompanyKind;
export type ReplyRules = { rules: Out<typeof core.taughtRules>; meanings: readonly core.ReplyMeaning[] };
export type Letter = core.Letter;
export type Breach = Out<typeof core.listBreaches>[number];
export type HelperStatus = Out<typeof core.helperStatus>;
export type HelperJob = NonNullable<HelperStatus["job"]>;
export type HostSettings = Out<typeof core.currentHostSettings>;
export type Updates = { installed: string | null; update: core.UpdateInfo | null; error: string | null };
export type SavedAgent = AgentInfo["saved"][number];
export type CredentialName = core.CredentialName;
export type PhoneUploadInfo = { available: false } | { available: true; host: string | null; container: boolean };
export type PhoneLink = { id: string; url: string; expiresAt: string };
export type ListingStatus = core.schema.ListingStatus;
export type IdentifierKind = core.schema.IdentifierKind;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** The request body key the error is about, like "host" or "identifiers.2", when there is one. */
    readonly field?: string,
  ) {
    super(message);
  }
}

/** The same error, about another field: a form re-aims an error at the control on screen. */
export const withField = (e: ApiError, field: string) => new ApiError(e.status, e.code, e.message, field);

export async function api<T>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = opts.method ?? "GET";
  // A Blob (an uploaded photo) goes as it is; anything else as JSON.
  const raw = opts.body instanceof Blob ? opts.body : null;
  const res = await fetch(`/api${path}`, {
    method,
    credentials: "same-origin",
    headers:
      method === "GET"
        ? {}
        : { "X-Broker-Break": "1", "Content-Type": raw ? raw.type || "application/octet-stream" : "application/json" },
    body: raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      data?.error?.code ?? "http_error",
      data?.error?.message ?? res.statusText,
      typeof data?.error?.field === "string" ? data.error.field : undefined,
    );
  }
  return data as T;
}

/** GET a path. The path is the query key, so a change anywhere can refresh everything under it. */
/** `keepPrevious` shows the last answer while another path loads, like a chart switching ranges. */
export function useApi<T>(
  path: string | null,
  opts: { refetchInterval?: number | ((query: Query<T, ApiError>) => number | false); keepPrevious?: boolean } = {},
) {
  return useQuery<T, ApiError>({
    queryKey: ["api", path] as QueryKey,
    queryFn: () => api<T>(path!),
    enabled: path !== null,
    refetchInterval: opts.refetchInterval,
    ...(opts.keepPrevious ? { placeholderData: keepPreviousData } : {}),
  });
}

/**
 * GET a path that decrypts personal details (a listing's URL, a person's
 * identifiers). The server logs each such read, so it's fetched once when
 * asked for, never refetched in the background, and dropped from memory as
 * soon as it's off screen.
 */
export function useReveal<T>(path: string | null) {
  return useQuery<T, ApiError>({
    queryKey: ["reveal", path] as QueryKey,
    queryFn: () => api<T>(path!),
    enabled: path !== null,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
}

/**
 * A change. Afterward every ordinary query refreshes, since the numbers on
 * each page depend on each other. Reveals aren't refetched (see useReveal).
 */
export function useChange<V, T = unknown>(fn: (vars: V) => Promise<T>) {
  const client = useQueryClient();
  return useMutation<T, ApiError, V>({
    mutationFn: fn,
    // Settled, not only on success: a change that failed partway (several requests) may have saved some.
    onSettled: () => client.invalidateQueries({ queryKey: ["api"] }),
  });
}

/** Listings for everyone, or for the person picked in the page's filter. */
export function useListings(person: string | undefined) {
  return useApi<Listing[]>(person ? `/listings?person=${encodeURIComponent(person)}` : "/listings");
}
