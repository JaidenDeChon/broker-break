import { expect, test } from "bun:test";
import { REPLY_ACTIONS, REPLY_MEANINGS, schema } from "@broker-break/core";
import type { Task } from "../src/lib/api";
import {
  ACTION_LABEL,
  CASE_LABEL,
  caseLabel,
  MEANING_LABEL,
  meaningInText,
  settledSteps,
  stagesWhen,
} from "../src/lib/autopilot";

test("every state, outcome, meaning and action has words", () => {
  for (const s of [...schema.CASE_STATES, ...schema.CASE_OUTCOMES]) expect(CASE_LABEL[s].says).toEndWith(".");
  for (const m of REPLY_MEANINGS) expect(MEANING_LABEL[m]).toBeTruthy();
  for (const a of REPLY_ACTIONS) expect(ACTION_LABEL[a]).toBeTruthy();
});

test("a closed request shows how it ended, an open one where it stands", () => {
  expect(caseLabel({ state: "closed", outcome: "deleted" }).label).toBe("Deleted");
  expect(caseLabel({ state: "waiting", outcome: null }).label).toBe("Asked");
});

test("a meaning keeps its capitals inside a sentence", () => {
  expect(meaningInText("wants_id")).toBe("asks for an ID");
  expect(meaningInText(null)).toBe("unclear");
});

test("settled steps are only the ones nobody was asked about, newest first", () => {
  const t = (id: string, decision: string | null, doneAt: string | null) =>
    ({ id, decision, doneAt, createdAt: "2026-12-01" }) as Task;
  const list = [
    t("a", "auto", "2026-12-02"),
    t("b", "done", "2026-12-05"),
    t("c", "auto", "2026-12-04"),
    t("d", null, null),
  ];
  expect(settledSteps(list).map((x) => x.id)).toEqual(["c", "a"]);
});

test("while it runs by itself, no stage says it's waiting for someone", () => {
  const words = (on: boolean) => {
    const { lanes, label } = stagesWhen(on);
    return [...lanes.map((l) => l.title), ...Object.values(label)].filter((w) => /\byour?\b/i.test(w));
  };
  expect(words(false)).toEqual(["Needs you", "Waiting for your OK", "Needs you"]);
  expect(words(true)).toEqual([]);
});
