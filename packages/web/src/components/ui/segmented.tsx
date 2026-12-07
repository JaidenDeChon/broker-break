import { useId } from "react";
import { cn } from "../../lib/utils";

/**
 * A small set of mutually exclusive choices, like a time range, as one row of
 * buttons. Underneath it's a native radio group, so arrow keys and screen
 * readers work as they do for any radio buttons.
 */
export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  className,
}: {
  label: string;
  options: { id: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  className?: string;
}) {
  const name = useId();
  return (
    <fieldset className={cn("inline-flex gap-0.5 rounded-lg border bg-muted/60 p-0.5", className)}>
      <legend className="sr-only">{label}</legend>
      {options.map((o) => (
        <label key={o.id} className="relative">
          <input
            type="radio"
            name={name}
            value={o.id}
            checked={o.id === value}
            onChange={() => onChange(o.id)}
            className="peer sr-only"
          />
          <span className="flex h-7 cursor-pointer items-center rounded-md px-3 text-xs font-medium text-muted-foreground transition-colors peer-checked:bg-card peer-checked:text-foreground peer-checked:shadow-xs peer-focus-visible:outline-2 peer-focus-visible:outline-ring hover:text-foreground hc:peer-checked:outline hc:peer-checked:outline-foreground">
            {o.label}
          </span>
        </label>
      ))}
    </fieldset>
  );
}
