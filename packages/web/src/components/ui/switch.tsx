import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

/** An on/off switch. Pass `aria-labelledby` or `aria-label`: its own text is only "On" or "Off". */
export function Switch({
  checked,
  onCheckedChange,
  className,
  ...props
}: Omit<ComponentProps<"button">, "onClick" | "role" | "type"> & {
  checked: boolean;
  onCheckedChange: (on: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "inline-flex h-7 w-14 shrink-0 cursor-pointer items-center rounded-full border p-0.5 transition-colors duration-100 disabled:cursor-default disabled:opacity-60",
        checked ? "border-primary bg-primary" : "border-input bg-muted",
        className,
      )}
      {...props}
    >
      <span
        aria-hidden
        className={cn(
          "size-5.5 rounded-full border bg-card shadow-xs transition-transform duration-300 ease-out",
          checked ? "translate-x-7 border-transparent" : "translate-x-0 border-input",
        )}
      />
    </button>
  );
}
