import { IdCard } from "lucide-react";

/** What a redacted ID is, in one place, for the dashboard and the phone page. */
export function RedactedIdExplainer({ compact = false }: { compact?: boolean }) {
  return (
    <div className="flex gap-3 text-sm">
      <IdCard aria-hidden className="mt-0.5 size-5 shrink-0 text-primary" />
      <div className="flex flex-col gap-1">
        <p>
          <strong className="font-semibold">A redacted ID</strong> is a photo of a physical photo ID, like a driver's
          license or state ID card, with the sensitive parts covered. A few sites won't remove a listing without one.
        </p>
        {compact ? null : (
          <ul className="list-disc pl-5 text-muted-foreground">
            <li>Keep the name and the photo of the face visible.</li>
            <li>Cover the ID number, the street address and any barcode. You can draw black boxes here.</li>
            <li>
              It's encrypted on this computer, and sent only to a site you say yes to (or all of them, if you turn that
              on).
            </li>
          </ul>
        )}
      </div>
    </div>
  );
}
