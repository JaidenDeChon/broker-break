import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

/** A small label. Callers color it with a lane's border and text (see lib/lanes.ts). */
export const Badge = ({ className, ...props }: ComponentProps<"span">) => (
  <span
    className={cn(
      "inline-flex items-center gap-1 rounded-full border bg-muted/60 px-2 py-0.5 text-xs font-medium whitespace-nowrap",
      className,
    )}
    {...props}
  />
);
