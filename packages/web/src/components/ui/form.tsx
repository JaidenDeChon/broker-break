import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

const field =
  "h-9 w-full rounded-lg border border-input bg-card px-3 text-sm shadow-xs transition-colors placeholder:text-muted-foreground disabled:opacity-60";

export const Input = ({ className, ...props }: ComponentProps<"input">) => (
  <input className={cn(field, className)} {...props} />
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

/** An API error under a form, read out by screen readers. */
export const FormError = ({ error }: { error: { message: string } | null | undefined }) =>
  error ? (
    <p role="alert" className="text-sm text-destructive">
      {error.message}
    </p>
  ) : null;
