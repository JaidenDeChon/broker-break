import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

const buttonVariants = cva(
  "inline-flex cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-[background-color,box-shadow,transform,filter] duration-200 ease-out active:translate-y-px disabled:pointer-events-none disabled:opacity-60 aria-disabled:cursor-default aria-disabled:opacity-60 aria-disabled:active:translate-y-0 [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        // A light sheen from the top gives the main action some body; high contrast keeps it solid.
        default:
          "bg-primary bg-[linear-gradient(to_bottom,rgb(255_255_255/0.12),rgb(255_255_255/0))] text-primary-foreground shadow-sm hover:shadow-md hover:brightness-105 hc:bg-none",
        outline: "border border-input bg-card shadow-xs hover:bg-muted",
        ghost: "hover:bg-muted",
        destructive: "border border-destructive bg-card text-destructive shadow-xs hover:bg-muted",
        // A name in a table that opens its details: reads as a link, wraps like text.
        link: "whitespace-normal text-left text-primary hover:underline",
      },
      size: {
        default: "h-9 px-4",
        sm: "h-8 px-3 text-xs",
        icon: "size-9",
        inline: "h-auto p-0",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

/** While `busy` (what it started is still running) it keeps the keyboard's focus and ignores presses. */
export function Button({
  className,
  variant,
  size,
  asChild = false,
  busy = false,
  onClick,
  ...props
}: ComponentProps<"button"> & VariantProps<typeof buttonVariants> & { asChild?: boolean; busy?: boolean }) {
  const Comp = asChild ? Slot.Root : "button";
  return (
    <Comp
      aria-disabled={busy || undefined}
      // Prevented, not only ignored: a busy submit button mustn't send its form again.
      onClick={busy ? (e) => e.preventDefault() : onClick}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}
