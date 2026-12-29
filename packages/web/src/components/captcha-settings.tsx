import { Download, Trash2 } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { api, type HelperJob, type HostSettings, type Setting, useApi, useChange } from "../lib/api";
import { useAutopilot } from "../lib/autopilot";
import { HelperJobView, HelperNote, useHelperJob } from "./helper-ui";
import { Loading } from "./page";
import { SettingRow } from "./people-forms";
import { Button } from "./ui/button";
import { Checkbox, FormError, Input, Label, useFieldError } from "./ui/form";

type CaptchaInfo = {
  model: { model: string; baseUrl: string } | null;
  suggested: { model: string; baseUrl: string; size: string };
  agentTries: boolean;
  pull: { state: "pulling" | "done" | "failed"; message: string } | null;
};

type ModelStatus = { reachable: boolean; installed: boolean; message: string };

/**
 * Settings > CAPTCHAs: whether the agent tries simple picture puzzles, and the
 * optional local vision model that answers them so the picture stays here.
 */
export function CaptchaSettings() {
  const info = useApi<CaptchaInfo>("/captcha", { refetchInterval: 5_000 });
  const settings = useApi<Setting[]>("/settings");
  const tries = settings.data?.find((s) => s.key === "captcha.agent_tries");
  const { on } = useAutopilot();
  if (!info.data) return <Loading error={info.error} />;
  return (
    <div className="flex flex-col gap-5">
      <p className="text-sm">
        When a site shows a simple picture puzzle, like "type these letters" or "pick the squares with crosswalks", the
        agent answers it, and tries once more if that's wrong.{" "}
        {on
          ? `Press-and-hold, sliders, audio and "checking your browser" pages it leaves alone. When a check stops it, it moves on, tries the site again later, and writes to it if it takes mail.`
          : `If both fail, the puzzle comes to you with a picture of the first one and what the agent tried. Press-and-hold, sliders, audio and "checking your browser" pages always come straight to you.`}{" "}
        Sites' terms forbid answering their CAPTCHAs by machine; turn this off if you'd rather it didn't.
      </p>
      {tries ? <SettingRow s={tries} /> : null}
      <LocalModel info={info.data} />
    </div>
  );
}

function LocalModel({ info }: { info: CaptchaInfo }) {
  const uid = useId();
  const [model, setModel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const saved = info.model;
  useEffect(() => {
    setModel(saved?.model ?? info.suggested.model);
    setBaseUrl(saved?.baseUrl ?? info.suggested.baseUrl);
  }, [saved?.model, saved?.baseUrl, info.suggested.model, info.suggested.baseUrl]);
  const status = useApi<ModelStatus>(saved ? "/captcha/model/status" : null, {
    refetchInterval: info.pull?.state === "pulling" ? 10_000 : undefined,
  });
  const save = useChange(() => api("/captcha/model", { method: "PUT", body: { model, baseUrl } }));
  const remove = useChange(() => api("/captcha/model", { method: "DELETE" }));
  const pull = useChange(() => api("/captcha/model/pull", { method: "POST" }));
  const { errorId, invalid } = useFieldError(save.error);
  const pulling = info.pull?.state === "pulling";
  return (
    <section aria-labelledby={`${uid}-h`} className="flex flex-col gap-3">
      <h3 id={`${uid}-h`} className="font-medium">
        Local model (optional)
      </h3>
      <p className="text-sm text-muted-foreground">
        Without one, the agent's own AI reads the puzzle, so its picture goes to that AI's company like every page the
        agent reads. A local model keeps it on this computer. It runs in Ollama: start the one that comes with Broker
        Break below, or point this at Ollama already on your computer (http://host.docker.internal:11434).{" "}
        {info.suggested.model} is {info.suggested.size}; it runs on the processor, so expect a few seconds to a minute
        per puzzle.
      </p>
      <BuiltInOllama />
      <form
        className="grid gap-3 sm:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate(undefined);
        }}
      >
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${uid}-model`}>Model</Label>
          <Input
            id={`${uid}-model`}
            {...invalid("model")}
            value={model}
            onChange={(e) => setModel(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${uid}-url`}>Ollama's address</Label>
          <Input
            id={`${uid}-url`}
            {...invalid("baseUrl")}
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <div className="flex flex-wrap gap-2 sm:col-span-2">
          <Button type="submit" size="sm" disabled={save.isPending}>
            {saved ? "Save" : "Use a local model"}
          </Button>
          {saved ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={pulling || pull.isPending || status.data?.installed}
                onClick={() => pull.mutate(undefined)}
              >
                <Download aria-hidden /> {status.data?.installed ? "Downloaded" : "Download"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={remove.isPending}
                onClick={() => remove.mutate(undefined)}
              >
                <Trash2 aria-hidden /> Stop using it
              </Button>
            </>
          ) : null}
        </div>
      </form>
      {saved ? (
        <p className="text-sm" role="status">
          {info.pull && info.pull.state !== "done" ? info.pull.message : (status.data?.message ?? "Checking…")}
        </p>
      ) : null}
      <FormError id={errorId} error={save.error ?? pull.error ?? remove.error} />
    </section>
  );
}

type ProfileInfo = { saved: boolean; bytes: number; inUse: boolean };

/** The agent browser's saved cookies, and a way to clear them (Settings > The agent's browser). */
export function SavedProfile() {
  const uid = useId();
  const info = useApi<ProfileInfo>("/browser-profile");
  const forget = useChange(() => api("/browser-profile", { method: "DELETE" }));
  return (
    <section aria-labelledby={`${uid}-h`} className="flex flex-col gap-3">
      <h3 id={`${uid}-h`} className="font-medium">
        Saved cookies
      </h3>
      <p className="text-sm text-muted-foreground">
        The agent's browser keeps sites' cookies between runs, like your own browser does, so a site that let it past a
        bot check once usually lets it back in for weeks. It doesn't keep history, form entries or passwords. The
        cookies are kept in the data folder without the vault's encryption. Clearing the cookies makes every site see a
        new visitor, and some may ask for their checks again.
      </p>
      {info.data ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm" role="status">
            {info.data.saved
              ? `Saved cookies and site data: ${(info.data.bytes / 1_000_000).toFixed(1)} MB${info.data.inUse ? ", in use by a run now" : ""}.`
              : "Nothing saved yet."}
          </p>
          {info.data.saved ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={forget.isPending || info.data.inUse}
              onClick={() => forget.mutate(undefined)}
            >
              <Trash2 aria-hidden /> Clear cookies
            </Button>
          ) : null}
        </div>
      ) : (
        <Loading error={info.error} />
      )}
      <FormError error={forget.error} />
    </section>
  );
}

/** The Ollama that comes with Broker Break (the captcha-model service), started and stopped by the helper. */
function BuiltInOllama() {
  const uid = useId();
  const settings = useApi<HostSettings>("/host-settings");
  const { helper, job, run, ready } = useHelperJob("captcha-model", (captchaModel: boolean) =>
    api<HelperJob>("/host-settings", { method: "PUT", body: { captchaModel } }),
  );
  if (!helper.data || !settings.data) return null;
  const on = settings.data.captchaModel;
  return (
    <div className="flex flex-col gap-2 rounded-lg border p-3">
      <div className="flex items-start gap-2 text-sm">
        <Checkbox
          id={`${uid}-ollama`}
          className="mt-1"
          checked={on}
          disabled={!ready || run.isPending}
          onChange={(e) => run.mutate(e.target.checked)}
        />
        <label htmlFor={`${uid}-ollama`}>
          <span className="font-medium">Run Broker Break's own Ollama</span>
          <span className="block text-muted-foreground">
            {on
              ? "Running. Use the address http://ollama:11434 below, then download the model."
              : "Starts it on this computer, now and whenever Broker Break starts. Broker Break restarts to do it; you'll sign in again."}
          </span>
        </label>
      </div>
      <HelperNote helper={helper.data} what="Starting it" />
      {job ? (
        <HelperJobView
          job={job}
          working={(step) => `${on ? "Stopping" : "Starting"} Ollama${step ? `: ${step}` : ""}…`}
          done="Done."
          failed="That didn't work. The details below say why."
        />
      ) : null}
      <FormError error={run.error} />
    </div>
  );
}
