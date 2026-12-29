import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

export const Table = ({ className, label, children, ...props }: ComponentProps<"table"> & { label?: string }) => (
  <div className="w-full overflow-x-auto rounded-xl border bg-card shadow-sm print:overflow-visible print:shadow-none">
    <table
      className={cn("w-full text-sm [&_tbody_tr]:transition-colors [&_tbody_tr:hover]:bg-muted/40", className)}
      {...props}
    >
      {label ? <caption className="sr-only">{label}</caption> : null}
      {children}
    </table>
  </div>
);
export const Th = ({ className, ...props }: ComponentProps<"th">) => (
  <th
    className={cn(
      "border-b bg-muted/60 px-3 py-2.5 text-left text-xs font-medium tracking-wide text-muted-foreground uppercase",
      className,
    )}
    {...props}
  />
);
export const Td = ({ className, ...props }: ComponentProps<"td">) => (
  <td className={cn("border-b px-3 py-2.5 align-top", className)} {...props} />
);
