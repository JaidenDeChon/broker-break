import { type ComponentProps, useId } from "react";
import { cn } from "../../lib/utils";

// A control an API error names (aria-invalid, see useFieldError) gets a red border.
const field =
  "h-9 w-full rounded-md border border-input bg-card px-3 text-sm shadow-xs transition-colors placeholder:text-muted-foreground disabled:opacity-60 aria-invalid:border-destructive aria-invalid:ring-1 aria-invalid:ring-destructive";

export const Input = ({ className, ...props }: ComponentProps<"input">) => (
  <input className={cn(field, className)} {...props} />
);

/**
 * A saved secret (a key, token or password), as a locked field of dots. The
 * browser never has the secret: the dots are a stand-in. Pair it with a
 * Replace button that swaps in an empty Input.
 */
export const SavedSecret = ({ className, ...props }: Omit<ComponentProps<"input">, "value" | "type" | "onChange">) => (
  <input
    className={cn(field, "cursor-not-allowed", className)}
    {...props}
    type="password"
    value="••••••••••••"
    readOnly
    disabled
    autoComplete="off"
  />
);

export const Textarea = ({ className, ...props }: ComponentProps<"textarea">) => (
  <textarea className={cn(field, "h-auto min-h-20 py-2", className)} {...props} />
);

export const Select = ({ className, ...props }: ComponentProps<"select">) => (
  <select className={cn(field, "pr-8", className)} {...props} />
);

export const Label = ({ className, ...props }: ComponentProps<"label">) => (
  // biome-ignore lint/a11y/noLabelWithoutControl: callers pass htmlFor or wrap the control
  <label className={cn("text-sm font-medium", className)} {...props} />
);

export const Checkbox = ({ className, ...props }: Omit<ComponentProps<"input">, "type">) => (
  <input type="checkbox" className={cn("size-4 accent-primary", className)} {...props} />
);

type FormErrorValue = { message: string; field?: string } | null | undefined;

/** An API error under a form, read out by screen readers. Pass `id` to tie it to a field (see useFieldError). */
export const FormError = ({ error, id }: { error: FormErrorValue; id?: string }) =>
  error ? (
    <p id={id} role="alert" className="text-sm text-destructive">
      {error.message}
    </p>
  ) : null;

/**
 * Ties a form's API error to the control it's about. `invalid(name)` gives that
 * control aria-invalid (a red border) and points its aria-describedby at the
 * error, so it's read out with the field; pass the control's own help id as
 * `describedBy` to keep it. Render the error with <FormError id={errorId} />.
 */
export function useFieldError(error: FormErrorValue) {
  const errorId = useId();
  const invalid = (name: string, describedBy?: string) => {
    const bad = Boolean(error) && error?.field === name;
    const ids = [describedBy, bad ? errorId : undefined].filter(Boolean).join(" ");
    return { "aria-invalid": bad || undefined, "aria-describedby": ids || undefined };
  };
  return { errorId, invalid };
}
