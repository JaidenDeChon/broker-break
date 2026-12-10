import { Globe, MonitorPlay } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { api, useApi } from "../lib/api";
import { PANE_RATIO, pointOnScreen, wheelPixels } from "../lib/live-screen";

export type LiveBrowserInfo = {
  id: string;
  kind: "run" | "person";
  run?: string;
  site?: string;
  task?: string;
  startedAt: string;
};

/** The agent browsers open now, for the run page and the cards. */
export const useLiveBrowsers = (on = true) =>
  useApi<LiveBrowserInfo[]>(on ? "/live" : null, { refetchInterval: 3_000 });

const KEYS = new Set(["Enter", "Backspace", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

/**
 * The agent's browser, live: its screen streamed into the page. Click into it
 * and type to get past a bot check yourself; the agent sees what you did, and
 * the browser keeps the cookie for later runs.
 */
export function LiveBrowser({ id, label, onUrl }: { id: string; label: string; onUrl?: (url: string) => void }) {
  /** The picture, and the agent's page size in CSS pixels. */
  const [frame, setFrame] = useState<{ data: string; width: number; height: number } | null>(null);
  const [url, setUrl] = useState("");
  const [gone, setGone] = useState(false);
  const [focused, setFocused] = useState(false);
  const pane = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setGone(false);
    setUrl("");
    setFrame(null);
    let es: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The agent's browser opens on its first step and closes when idle, so
    // "retry" means wait and reconnect; only "gone" means it has closed.
    const connect = (again: boolean) => {
      es = new EventSource(`/api/live/${encodeURIComponent(id)}/stream${again ? "?again=1" : ""}`);
      es.addEventListener("frame", (e) => {
        const f: { data: string; width?: number; height?: number } = JSON.parse((e as MessageEvent).data);
        setFrame({ data: f.data, width: f.width || 1280, height: f.height || 720 });
      });
      es.addEventListener("page", (e) => setUrl(JSON.parse((e as MessageEvent).data).url));
      es.addEventListener("retry", () => {
        es?.close();
        timer = setTimeout(() => connect(true), 2_000);
      });
      es.addEventListener("gone", () => {
        setGone(true);
        es?.close();
      });
      // A refused stream (the browser closed between polls) doesn't reconnect by itself.
      es.onerror = () => {
        if (es?.readyState === EventSource.CLOSED) setGone(true);
      };
    };
    connect(false);
    return () => {
      clearTimeout(timer);
      es?.close();
    };
  }, [id]);

  // Tells the card which page is showing, for "Add this page".
  const onUrlRef = useRef(onUrl);
  onUrlRef.current = onUrl;
  useEffect(() => onUrlRef.current?.(url), [url]);

  // One at a time, so fast typing reaches the page in order.
  const queue = useRef(Promise.resolve());
  const send = (body: unknown) => {
    queue.current = queue.current
      .then(() => api(`/live/${encodeURIComponent(id)}/input`, { method: "POST", body }))
      .then(
        () => {},
        () => {},
      );
  };
  const at = (e: { clientX: number; clientY: number }) =>
    pane.current && frame
      ? pointOnScreen(pane.current.getBoundingClientRect(), frame.width / frame.height, e.clientX, e.clientY)
      : null;

  // Scrolling over the pane scrolls the agent's page and never the dashboard.
  // React listens to wheels passively, so it can't stop the page scrolling: listen here.
  const onWheel = useRef<(e: WheelEvent) => void>(() => {});
  // A pinch (ctrl + wheel) zooms the dashboard as usual, and a sideways swipe,
  // which the agent's page doesn't take, scrolls whatever it would have.
  onWheel.current = (e) => {
    if (e.ctrlKey || !e.deltaY) return;
    e.preventDefault();
    const p = at(e);
    const deltaY = wheelPixels(e, frame?.height ?? 0);
    if (p && deltaY) send({ type: "wheel", ...p, deltaY });
  };
  const live = Boolean(frame) && !gone;
  useEffect(() => {
    const el = pane.current;
    if (!live || !el) return;
    const wheel = (e: WheelEvent) => onWheel.current(e);
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [live]);
  const onKey = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (KEYS.has(e.key)) {
      e.preventDefault();
      send({ type: "key", key: e.key });
    } else if (e.key.length === 1) {
      e.preventDefault();
      send({ type: "text", text: e.key });
    }
  };

  return (
    <figure className="flex flex-col overflow-hidden rounded-lg border bg-card shadow-sm">
      <figcaption className="flex items-center gap-2 border-b bg-muted/50 px-3 py-2 text-xs">
        <span className="flex gap-1" aria-hidden>
          <span className="size-2.5 rounded-full bg-muted-foreground/30" />
          <span className="size-2.5 rounded-full bg-muted-foreground/30" />
          <span className="size-2.5 rounded-full bg-muted-foreground/30" />
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md border bg-background px-2 py-1 font-mono text-muted-foreground">
          <Globe aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">{url || "about:blank"}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1 font-medium text-lane-needs">
          <MonitorPlay aria-hidden className="size-3.5" /> {gone ? "Closed" : "Live"}
        </span>
      </figcaption>
      {/* One shape from connecting to closed, so the pane never changes the page's height. */}
      <div style={{ aspectRatio: PANE_RATIO }} className="relative w-full bg-muted/30">
        {live && frame ? (
          <div
            ref={pane}
            role="application"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: role application is interactive: it takes clicks and keys
            tabIndex={0}
            aria-label={`${label}. Click to use it; typing goes to the page.`}
            onKeyDown={onKey}
            onClick={(e) => {
              const p = at(e);
              if (p) send({ type: "click", ...p });
            }}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            className="absolute inset-0 cursor-pointer outline-none"
          >
            <img
              src={`data:image/jpeg;base64,${frame.data}`}
              alt=""
              draggable={false}
              className="size-full select-none object-contain"
            />
            {/* Over the picture, so keyboard users see where focus is. */}
            {focused ? (
              <span aria-hidden className="pointer-events-none absolute inset-0 ring-2 ring-primary ring-inset" />
            ) : null}
          </div>
        ) : (
          <p className="p-6 text-sm text-muted-foreground">
            {gone ? "This browser has closed." : "Connecting to the agent's browser…"}
          </p>
        )}
      </div>
    </figure>
  );
}
