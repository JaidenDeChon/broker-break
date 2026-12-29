import { Trash2 } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { api, type Jurisdiction, type Letter, type ReplyRules, useApi, useChange } from "../lib/api";
import { MEANING_LABEL } from "../lib/autopilot";
import { Loading } from "./page";
import { Button } from "./ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card";
import { CopyButton } from "./ui/copy-button";
import { FormError, Input, Label, Select, useFieldError } from "./ui/form";

/** Settings > Letters: phrases people taught it, and a blank letter for someone who isn't in the app. */
export function LettersSettings() {
  return (
    <Card id="letters" className="scroll-mt-8">
      <CardHeader>
        <CardTitle>Letters</CardTitle>
        <CardDescription>
          Broker Break reads what companies answer by itself. These are extras, for when you'd like them.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        <TaughtPhrases />
        <BlankLetter />
      </CardContent>
    </Card>
  );
}

function TaughtPhrases() {
  const uid = useId();
  const data = useApi<ReplyRules>("/reply-rules");
  const [phrase, setPhrase] = useState("");
  const [meaning, setMeaning] = useState("done");
  const teach = useChange(() => api("/reply-rules", { method: "POST", body: { meaning, phrase } }));
  const forget = useChange((p: string) => api("/reply-rules", { method: "DELETE", body: { phrase: p } }));
  const { errorId, invalid } = useFieldError(teach.error);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    teach.mutate(undefined, { onSuccess: () => setPhrase("") });
  };
  if (!data.data) return <Loading error={data.error} />;
  return (
    <section aria-labelledby={`${uid}-h`} className="flex flex-col gap-3">
      <h3 id={`${uid}-h`} className="text-sm font-medium">
        Teach it a phrase
      </h3>
      <p className="text-sm text-muted-foreground">
        If a company's answer was read wrong, give a few words from it and what they mean. It counts from the next
        answer on, from any company.
      </p>
      <form onSubmit={submit} className="grid items-end gap-3 sm:grid-cols-[1fr_14rem_auto]">
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${uid}-phrase`}>Words from the answer</Label>
          <Input
            id={`${uid}-phrase`}
            {...invalid("phrase")}
            required
            placeholder="has been taken off our files"
            value={phrase}
            onChange={(e) => setPhrase(e.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${uid}-meaning`}>What they mean</Label>
          <Select id={`${uid}-meaning`} value={meaning} onChange={(e) => setMeaning(e.target.value)}>
            {data.data.meanings.map((m) => (
              <option key={m} value={m}>
                {MEANING_LABEL[m] ?? m}
              </option>
            ))}
          </Select>
        </div>
        <Button type="submit" variant="outline" disabled={teach.isPending || !phrase.trim()}>
          Teach
        </Button>
      </form>
      <FormError id={errorId} error={teach.error ?? forget.error} />
      {data.data.rules.length ? (
        <ul className="flex flex-col divide-y rounded-xl border text-sm">
          {data.data.rules.map((r) => (
            <li key={r.phrase} className="flex items-center gap-3 px-3 py-2">
              <span className="min-w-0 flex-1 break-words">"{r.phrase}"</span>
              <span className="text-muted-foreground">{MEANING_LABEL[r.meaning] ?? r.meaning}</span>
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Forget "${r.phrase}"`}
                disabled={forget.isPending}
                onClick={() => forget.mutate(r.phrase)}
              >
                <Trash2 aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function BlankLetter() {
  const uid = useId();
  const states = useApi<Jurisdiction[]>("/jurisdictions");
  const [state, setState] = useState("");
  const letter = useApi<Letter>(state ? `/letters/blank/${state}` : null);
  return (
    <section aria-labelledby={`${uid}-h`} className="flex flex-col gap-3">
      <h3 id={`${uid}-h`} className="text-sm font-medium">
        A blank letter for someone else
      </h3>
      <p className="text-sm text-muted-foreground">
        For a friend who isn't in Broker Break: the same letter, with blanks to fill in. It cites their state's privacy
        law where there is one.
      </p>
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${uid}-state`}>Where they live</Label>
        <Select id={`${uid}-state`} className="w-64" value={state} onChange={(e) => setState(e.target.value)}>
          <option value="">Pick a state</option>
          {states.data?.map((j) => (
            <option key={j.code} value={j.code}>
              {j.name}
            </option>
          ))}
        </Select>
      </div>
      {letter.data ? <LetterText letter={letter.data} /> : state ? <Loading error={letter.error} /> : null}
    </section>
  );
}

/** A letter's subject and words, with a button that copies both. */
export function LetterText({ letter }: { letter: Letter }) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border bg-muted/30 p-4 text-sm">
      <p className="font-medium">{letter.subject}</p>
      <p className="whitespace-pre-wrap break-words">{letter.text}</p>
      <div>
        <CopyButton text={`${letter.subject}\n\n${letter.text}`} label="Copy the letter" />
      </div>
    </div>
  );
}
