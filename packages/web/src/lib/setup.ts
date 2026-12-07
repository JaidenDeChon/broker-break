import { useNavigate, useSearch } from "@tanstack/react-router";

/** The setup wizard's steps, in order. The open step is in the URL (?setup=<id>), so any page can link to one. */
export const SETUP_STEPS = [
  "welcome",
  "agent",
  "people",
  "inbox",
  "discord",
  "sms",
  "breaches",
  "schedule",
  "finish",
] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

export const isSetupStep = (v: unknown): v is SetupStep => SETUP_STEPS.includes(v as SetupStep);

/** Opens the wizard (at a step, or where setup left off), or closes it. */
export function useSetupWizard() {
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as { setup?: SetupStep | "next" };
  const go = (setup: SetupStep | "next" | undefined) =>
    navigate({ to: ".", search: (s: Record<string, unknown>) => ({ ...s, setup }), replace: true });
  return {
    /** The open step; "next" until the wizard has picked where to start. */
    step: search.setup,
    open: (step: SetupStep | "next" = "next") => go(step),
    close: () => go(undefined),
    goTo: (step: SetupStep) => go(step),
  };
}
