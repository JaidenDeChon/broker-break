import { type ReactNode, useId } from "react";

/**
 * Pieces for the few steps a person does on their own computer, outside the
 * dashboard: numbered steps, and drawings of the system windows to look for
 * (the app can't show the real ones). Shared by every card that hands a file
 * to download and open.
 */

export type Os = "mac" | "windows" | "linux";

/** A best guess at the computer this browser is on. Phones get the Mac steps' wording, which says to use the computer. */
export const guessOs = (): Os =>
  /Windows/i.test(navigator.userAgent)
    ? "windows"
    : /Linux/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent)
      ? "linux"
      : "mac";

export const OS_NAMES: Record<Os, string> = { mac: "Mac", windows: "Windows", linux: "Linux" };

export function HostStep({
  n,
  icon,
  title,
  children,
}: {
  n: number;
  icon: ReactNode;
  title: string;
  children: ReactNode;
}) {
  const uid = useId();
  return (
    <li aria-labelledby={uid} className="flex gap-3">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary [&_svg]:size-4">
        {icon}
      </span>
      <div className="flex min-w-0 flex-col gap-2">
        <p id={uid} className="font-medium">
          {n}. {title}
        </p>
        {children}
      </div>
    </li>
  );
}

/** A drawing of a system window to look for. */
export function Mock({ children, label }: { children: ReactNode; label: string }) {
  return (
    <figure className="flex flex-col gap-1">
      <div aria-hidden className="max-w-md rounded-lg border bg-muted/40 p-3 text-sm shadow-sm">
        {children}
      </div>
      <figcaption className="text-xs text-muted-foreground">{label}</figcaption>
    </figure>
  );
}

/** The button to click, in a drawing. */
export const Highlight = ({ children }: { children: ReactNode }) => (
  <span className="shrink-0 whitespace-nowrap rounded-md bg-primary px-2 py-0.5 text-primary-foreground ring-2 ring-primary/40 ring-offset-2 ring-offset-background">
    {children}
  </span>
);

/** macOS's first-time block for a downloaded app or script, and how past it. */
export function MacOpenAnyway({ name }: { name: string }) {
  return (
    <>
      <p className="text-sm text-muted-foreground">
        The first time, macOS says it couldn't check “{name}” and doesn't open it. Click <b>Done</b>, open{" "}
        <b>System Settings</b>, go to <b>Privacy &amp; Security</b>, scroll down, and click <b>Open Anyway</b>. Confirm
        with your password or Touch ID, then click <b>Open Anyway</b> once more.
      </p>
      <Mock label="What to look for in System Settings > Privacy & Security">
        <p className="font-medium">Security</p>
        <div className="mt-2 flex items-center justify-between gap-3">
          <span>“{name}” was blocked to protect your Mac.</span>
          <Highlight>Open Anyway</Highlight>
        </div>
      </Mock>
    </>
  );
}

/** Windows' first-time block for a downloaded file, and how past it. */
export function WindowsRunAnyway({ name }: { name: string }) {
  return (
    <>
      <p className="text-sm text-muted-foreground">
        If your browser says the file isn't commonly downloaded, choose <b>Keep</b> (in Edge, it's under the <b>…</b>{" "}
        menu next to the download). When you open it, Windows may say it protected your PC: click <b>More info</b>, then{" "}
        <b>Run anyway</b>.
      </p>
      <Mock label="What to look for in the blue Windows window, after clicking More info">
        <p className="font-medium">Windows protected your PC</p>
        <p className="mt-1 text-xs text-muted-foreground">App: {name}</p>
        <div className="mt-3 flex justify-end gap-2">
          <Highlight>Run anyway</Highlight>
          <span className="rounded-md border px-2 py-0.5">Don't run</span>
        </div>
      </Mock>
    </>
  );
}
