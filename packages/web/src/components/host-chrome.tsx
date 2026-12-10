import { CheckCircle2, Download, FolderOpen, MousePointerClick, ShieldCheck } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { useApi } from "../lib/api";
import { Loading } from "./page";
import { Button } from "./ui/button";
import { Segmented } from "./ui/segmented";

type HostChromeInfo = { open: true; browser: string } | { open: false; port: number };
type Os = "mac" | "windows";

const guessOs = (): Os => (/Windows/i.test(navigator.userAgent) ? "windows" : "mac");

/**
 * Settings > Chrome on this computer: agents browse in a Chrome on the
 * person's own Mac or PC, which sites trust more than the app's built-in
 * browser. The app runs in Docker and can't open programs here, so the person
 * downloads a small helper and opens it once; this card shows each step and
 * turns green when Chrome answers.
 */
export function HostChromeSettings() {
  const info = useApi<HostChromeInfo>("/browser/host", { refetchInterval: 5_000 });
  const [os, setOs] = useState<Os>(guessOs);
  if (!info.data) return <Loading error={info.error} />;
  if (info.data.open) {
    return (
      <div className="flex flex-col gap-3">
        <p className="flex items-center gap-2 font-medium" role="status">
          <CheckCircle2 aria-hidden className="size-5 text-emerald-600 dark:text-emerald-400" />
          Connected. Agents browse in Chrome on this computer.
        </p>
        <p className="text-sm text-muted-foreground">
          It opens by itself when you log in. Leave its window open (it can sit behind other windows); you can watch the
          agent in it, or here on the Runs page. If you quit it, agents use the app's own browser until it's back. It's
          a separate Chrome with its own profile, so don't sign in to your own accounts in it: other programs on this
          computer can control it.
        </p>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-5">
      <p className="text-sm">
        Some sites block the app's built-in browser on sight, because to them it looks like a server, not a person.
        Agents get much further in a real Chrome on this computer. Setting it up takes a minute, once.
      </p>
      <Segmented<Os>
        label="Your computer"
        value={os}
        onChange={setOs}
        className="self-start"
        options={[
          { id: "mac", label: "Mac" },
          { id: "windows", label: "Windows" },
        ]}
      />
      <ol className="flex flex-col gap-4">
        <Step n={1} icon={<Download aria-hidden />} title="Download the helper">
          <Button asChild className="self-start">
            <a href={`/api/browser/host/helper/${os}`} download>
              <Download aria-hidden /> Download for {os === "mac" ? "Mac" : "Windows"}
            </a>
          </Button>
          <p className="text-sm text-muted-foreground">
            You need Google Chrome installed. The helper only opens it with its own profile, separate from yours.
          </p>
        </Step>
        <Step n={2} icon={<FolderOpen aria-hidden />} title="Open it">
          <p className="text-sm text-muted-foreground">
            {os === "mac"
              ? "In your Downloads folder, double-click Broker Break Chrome.zip, then double-click the Broker Break Chrome app that appears."
              : "In your Downloads folder, double-click Broker Break Chrome."}
          </p>
        </Step>
        <Step n={3} icon={<ShieldCheck aria-hidden />} title="Allow it, the first time only">
          {os === "mac" ? <MacOpenAnyway /> : <WindowsRunAnyway />}
        </Step>
        <Step n={4} icon={<MousePointerClick aria-hidden />} title="That's it">
          <p className="text-sm text-muted-foreground">
            A Chrome window opens, and this card turns green by itself. From then on it opens whenever you log in.
          </p>
          <p className="text-sm text-muted-foreground" role="status">
            Waiting for Chrome…
          </p>
        </Step>
      </ol>
    </div>
  );
}

function Step({ n, icon, title, children }: { n: number; icon: ReactNode; title: string; children: ReactNode }) {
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

/** A drawing of the setting to look for, since the app can't show the real one. */
function Mock({ children, label }: { children: ReactNode; label: string }) {
  return (
    <figure className="flex flex-col gap-1">
      <div aria-hidden className="max-w-md rounded-lg border bg-muted/40 p-3 text-sm shadow-sm">
        {children}
      </div>
      <figcaption className="text-xs text-muted-foreground">{label}</figcaption>
    </figure>
  );
}

const Highlight = ({ children }: { children: ReactNode }) => (
  <span className="shrink-0 whitespace-nowrap rounded-md bg-primary px-2 py-0.5 text-primary-foreground ring-2 ring-primary/40 ring-offset-2 ring-offset-background">
    {children}
  </span>
);

function MacOpenAnyway() {
  return (
    <>
      <p className="text-sm text-muted-foreground">
        macOS stops apps that aren't from the App Store the first time and says it couldn't check this one. Click{" "}
        <b>Done</b>, open <b>System Settings</b>, go to <b>Privacy &amp; Security</b>, scroll down, and click{" "}
        <b>Open Anyway</b> next to Broker Break Chrome. Then confirm with your password or Touch ID.
      </p>
      <Mock label="What to look for in System Settings > Privacy & Security">
        <p className="font-medium">Security</p>
        <div className="mt-2 flex items-center justify-between gap-3">
          <span>“Broker Break Chrome” was blocked to protect your Mac.</span>
          <Highlight>Open Anyway</Highlight>
        </div>
      </Mock>
      <p className="text-sm text-muted-foreground">
        It may also ask to allow it in the background: that's what opens Chrome when you log in. You can turn that off
        later under System Settings &gt; General &gt; Login Items, or open the helper again and pick{" "}
        <b>Stop opening it at login</b>.
      </p>
    </>
  );
}

function WindowsRunAnyway() {
  return (
    <>
      <p className="text-sm text-muted-foreground">
        Windows may say it protected your PC from an unrecognized app. Click <b>More info</b>, then <b>Run anyway</b>.
      </p>
      <Mock label="What to look for in the blue Windows window">
        <p className="font-medium">Windows protected your PC</p>
        <p className="mt-1 text-xs text-muted-foreground">App: Broker Break Chrome.bat</p>
        <div className="mt-3 flex justify-end gap-2">
          <Highlight>Run anyway</Highlight>
          <span className="rounded-md border px-2 py-0.5">Don't run</span>
        </div>
      </Mock>
      <p className="text-sm text-muted-foreground">
        To stop it opening when you log in, turn it off under Settings &gt; Apps &gt; Startup.
      </p>
    </>
  );
}
