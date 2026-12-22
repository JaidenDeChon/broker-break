/**
 * After an update the app restarts and the dashboard asks to sign in again,
 * but an open tab keeps running the old dashboard script: signing in doesn't
 * load the page again. So the tab compares the script it runs with the one
 * the server's page names now, and reloads when they differ.
 */

/** The page's entry script, like "/assets/main-Czd1kwMr.js", from its HTML. */
export function entryScript(html: string): string | null {
  return /<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/.exec(html)?.[1] ?? null;
}

/** The entry script this tab is running. */
const running = () =>
  document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.getAttribute("src") ?? null;

/** Reloads the tab if the server now serves another build. Errors (the app restarting) are ignored. */
export async function reloadIfNewBuild(fetchFn: typeof fetch = fetch) {
  const mine = running();
  if (!mine) return;
  try {
    const res = await fetchFn("/", { cache: "no-store", credentials: "same-origin" });
    const now = res.ok ? entryScript(await res.text()) : null;
    if (now && now !== mine) location.reload();
  } catch {}
}

/** Checks every minute and whenever the tab comes back into view. Returns a stop function. */
export function watchForNewBuild(everyMs = 60_000) {
  const check = () => void reloadIfNewBuild();
  const onVisible = () => {
    if (document.visibilityState === "visible") check();
  };
  const timer = setInterval(check, everyMs);
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisible);
  };
}
