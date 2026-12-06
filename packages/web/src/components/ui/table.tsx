import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

export const Table = ({ className, ...props }: ComponentProps<"table">) => (
  <div className="w-full overflow-x-auto rounded-lg border">
    <table className={cn("w-full text-sm", className)} {...props} />
  </div>
);
export const Th = ({ className, ...props }: ComponentProps<"th">) => (
  <th className={cn("border-b bg-muted px-3 py-2 text-left font-medium", className)} {...props} />
);
export const Td = ({ className, ...props }: ComponentProps<"td">) => (
  <td className={cn("border-b px-3 py-2 align-top", className)} {...props} />
);
