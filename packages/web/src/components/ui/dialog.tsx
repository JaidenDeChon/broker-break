import { X } from "lucide-react";
import { Dialog as Radix } from "radix-ui";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";

/**
 * A centered dialog. Closing it (Escape, the X, the backdrop) calls onClose.
 * `bare` drops the header and padding for a dialog that lays itself out (the
 * setup wizard): the title is then for screen readers only, and focus goes to
 * the dialog itself rather than its close button.
 */
export function Dialog({
  open,
  onClose,
  title,
  description,
  className,
  bare = false,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  className?: string;
  bare?: boolean;
  children: ReactNode;
}) {
  const close = (
    <Radix.Close
      className={cn("rounded-lg p-1 transition-colors hover:bg-muted", bare && "absolute top-3 right-3 z-10")}
      aria-label="Close"
    >
      <X className="size-5" />
    </Radix.Close>
  );
  const describe = (cls: string) =>
    description ? (
      <Radix.Description className={cls}>{description}</Radix.Description>
    ) : (
      <Radix.Description className="sr-only">Dialog</Radix.Description>
    );
  return (
    <Radix.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <Radix.Portal>
        <Radix.Overlay className="fixed inset-0 z-40 bg-black/50 backdrop-blur-[2px] data-[state=closed]:animate-fade-out data-[state=open]:animate-fade-in" />
        <Radix.Content
          onOpenAutoFocus={
            bare
              ? (e) => {
                  e.preventDefault();
                  (e.currentTarget as HTMLElement).focus();
                }
              : undefined
          }
          className={cn(
            "fixed top-1/2 left-1/2 z-50 flex max-h-[90vh] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col rounded-2xl border bg-card shadow-lg outline-none data-[state=closed]:animate-fade-out data-[state=open]:animate-fade-in",
            bare && "overflow-hidden",
            className,
          )}
        >
          {bare ? (
            <>
              <Radix.Title className="sr-only">{title}</Radix.Title>
              {describe("sr-only")}
              {close}
              {children}
            </>
          ) : (
            <>
              <div className="flex items-start justify-between gap-4 border-b p-4">
                <div>
                  <Radix.Title className="text-lg font-semibold tracking-tight">{title}</Radix.Title>
                  {describe("text-sm text-muted-foreground")}
                </div>
                {close}
              </div>
              <div className="flex-1 overflow-y-auto p-4">{children}</div>
            </>
          )}
        </Radix.Content>
      </Radix.Portal>
    </Radix.Root>
  );
}
