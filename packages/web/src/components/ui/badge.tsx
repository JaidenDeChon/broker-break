import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

export const Badge = ({ className, ...props }: ComponentProps<"span">) => (
  <span
    className={cn("inline-flex items-center rounded-sm border px-1.5 py-0.5 text-xs font-medium", className)}
    {...props}
  />
);
