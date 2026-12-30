import { type ComponentProps, useEffect, useId, useRef, useState } from "react";
import { cn } from "../../lib/utils";
import { Button } from "./button";

// A control an API error names (aria-invalid, see useFieldError) gets a red border.
const field =
  "h-9 w-full rounded-md border border-input bg-card px-3 text-sm shadow-xs transition-colors placeholder:text-muted-foreground disabled:opacity-60 aria-invalid:border-destructive aria-invalid:ring-1 aria-invalid:ring-destructive";

export const Input = ({ className, ...props }: ComponentProps<"input">) => (
  <input className={cn(field, className)} {...props} />
);

/**
 * A saved secret (a key, token or password), as a read-only field of dots.
 * The browser never has the secret: the dots are a stand-in, and screen
 * readers hear "Saved, hidden" with it. It stays in the tab order so its help
 * is heard too.
 */
export function SavedSecret({
  className,
  "aria-describedby": describedBy,
  ...props
}: Omit<ComponentProps<"input">, "value" | "type" | "onChange">) {
  const hint = useId();
  return (
    <>
      <span id={hint} className="sr-only">
        Saved, hidden.
      </span>
      <input
        className={cn(field, "cursor-default bg-muted text-muted-foreground", className)}
        {...props}
        aria-describedby={[hint, describedBy].filter(Boolean).join(" ")}
        type="text"
        value="••••••••••••"
        readOnly
        autoComplete="off"
      />
    </>
  );
}

/**
 * A secret field that may have one saved: the dots, with Replace to type a new
 * one and Keep saved to go back (which empties it). `open` shows the empty field
 * even with one saved, like when a change needs it entered again. Remount it
 * (a new `key`) after a save to show the dots again.
 */
export function SecretInput({
  saved,
  open = false,
  value,
  onValueChange,
  describedBy,
  ...props
}: Omit<ComponentProps<"input">, "value" | "onChange" | "type"> & {
  saved: boolean;
  open?: boolean;
  value: string;
  onValueChange: (value: string) => void;
  describedBy?: string;
}) {
  const [replacing, setReplacing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // Focus follows Replace, so the empty field is where typing goes.
  useEffect(() => {
    if (replacing) input.current?.focus();
  }, [replacing]);
  const locked = saved && !replacing && !open;
  return (
    <div className="flex gap-2">
      {locked ? (
        <SavedSecret id={props.id} aria-describedby={describedBy} />
      ) : (
        <input
          className={cn(field)}
          aria-describedby={describedBy}
          {...props}
          type="password"
          autoComplete="off"
          ref={input}
          value={value}
          onChange={(e) => onValueChange(e.target.value)}
        />
      )}
      {saved && !open ? (
        <Button
          type="button"
          variant="outline"
          className="h-9"
          onClick={() => {
            setReplacing(!replacing);
            onValueChange("");
          }}
        >
          {replacing ? "Keep saved" : "Replace"}
        </Button>
      ) : null}
    </div>
  );
}

export const Textarea = ({ className, ...props }: ComponentProps<"textarea">) => (
  <textarea className={cn(field, "h-auto min-h-20 py-2", className)} {...props} />
);

/** While `busy` (its last change is being saved) it keeps the keyboard's focus and ignores picks. */
export const Select = ({
  className,
  busy = false,
  onChange,
  ...props
}: ComponentProps<"select"> & { busy?: boolean }) => (
  <select
    aria-disabled={busy || undefined}
    onChange={(e) => {
      if (!busy) onChange?.(e);
    }}
    className={cn(field, "pr-8 aria-disabled:opacity-60", className)}
    {...props}
  />
);

export const Label = ({ className, ...props }: ComponentProps<"label">) => (
  // biome-ignore lint/a11y/noLabelWithoutControl: callers pass htmlFor or wrap the control
  <label className={cn("text-sm font-medium", className)} {...props} />
);

/** While `busy` (its last change is being saved) it keeps the keyboard's focus and ignores presses. */
export const Checkbox = ({
  className,
  busy = false,
  onChange,
  ...props
}: Omit<ComponentProps<"input">, "type"> & { busy?: boolean }) => (
  <input
    type="checkbox"
    aria-disabled={busy || undefined}
    onChange={(e) => {
      if (!busy) onChange?.(e);
    }}
    className={cn("size-4 accent-primary aria-disabled:opacity-60", className)}
    {...props}
  />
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
