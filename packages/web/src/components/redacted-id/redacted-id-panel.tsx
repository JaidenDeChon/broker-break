import { ImageUp, Trash2 } from "lucide-react";
import { type DragEvent, useEffect, useRef, useState } from "react";
import { api, useChange } from "../../lib/api";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { FormError } from "../ui/form";
import { RedactedIdExplainer } from "./explainer";
import { PhoneUploadButton } from "./phone-upload";
import { RedactEditor } from "./redact-editor";

/**
 * One person's redacted ID: what it is, whether one is on file, and two ways
 * to add one (a photo on this computer, or the phone). Self-contained, so a
 * person page or a setup step can drop it in with just the person.
 */
export function RedactedIdPanel({ person }: { person: { id: string; displayName: string; hasIdDocument: boolean } }) {
  const [file, setFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const save = useChange((jpeg: Blob) => api(`/people/${person.id}/id-document`, { method: "PUT", body: jpeg }));
  const remove = useChange(() => api(`/people/${person.id}/id-document`, { method: "DELETE" }));

  const pick = (f: File | undefined) => {
    if (f?.type.startsWith("image/")) setFile(f);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    pick(e.dataTransfer.files[0]);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="text-sm font-semibold">Redacted ID</h4>
        {person.hasIdDocument ? <Badge>On file</Badge> : <Badge>Not added</Badge>}
      </div>
      <RedactedIdExplainer compact={person.hasIdDocument} />

      {file ? (
        <RedactEditor
          file={file}
          busy={save.isPending}
          onCancel={() => setFile(null)}
          onDone={(jpeg) => save.mutate(jpeg, { onSuccess: () => setFile(null) })}
        />
      ) : (
        <>
          {person.hasIdDocument ? <ViewId personId={person.id} /> : null}
          <section
            aria-label="Add a photo of the ID"
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            className={cn(
              "flex flex-wrap items-center gap-2 rounded-lg border border-dashed p-3",
              dragging && "border-primary bg-primary/5",
            )}
          >
            <PhoneUploadButton personId={person.id} displayName={person.displayName} />
            <Button type="button" variant="outline" onClick={() => picker.current?.click()}>
              <ImageUp aria-hidden /> Choose a photo
            </Button>
            <span className="text-xs text-muted-foreground">or drop one here</span>
            <input
              ref={picker}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="sr-only"
              tabIndex={-1}
              aria-hidden
              onChange={(e) => {
                pick(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
            {person.hasIdDocument ? (
              confirmRemove ? (
                <span role="alert" className="flex items-center gap-2 text-sm">
                  Delete the ID on file?
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(undefined, { onSuccess: () => setConfirmRemove(false) })}
                  >
                    Yes, delete
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmRemove(false)}>
                    Keep
                  </Button>
                </span>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="ml-auto"
                  onClick={() => setConfirmRemove(true)}
                >
                  <Trash2 aria-hidden /> Delete
                </Button>
              )
            ) : null}
          </section>
        </>
      )}
      <FormError error={save.error ?? remove.error} />
    </div>
  );
}

/** Shows the ID on file. Looking decrypts it and is logged, so it's only fetched when asked for. */
function ViewId({ personId }: { personId: string }) {
  const [shown, setShown] = useState<{ url: string; pdf: boolean } | null>(null);
  const url = shown?.url;
  const [error, setError] = useState<string | null>(null);
  useEffect(
    () => () => {
      if (url) URL.revokeObjectURL(url);
    },
    [url],
  );
  if (shown) {
    return (
      <div className="flex flex-col gap-2">
        {shown.pdf ? (
          <a href={shown.url} target="_blank" rel="noreferrer" className="text-sm underline">
            Open the ID on file (PDF)
          </a>
        ) : (
          <img src={shown.url} alt="The redacted ID on file" className="max-h-72 self-start rounded-lg border" />
        )}
        <Button size="sm" variant="ghost" className="self-start" onClick={() => setShown(null)}>
          Hide
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1">
      <Button
        size="sm"
        variant="outline"
        className="self-start"
        onClick={async () => {
          setError(null);
          const res = await fetch(`/api/people/${personId}/id-document`, { credentials: "same-origin" });
          if (!res.ok) return setError("Couldn't open the ID on file.");
          const blob = await res.blob();
          setShown({ url: URL.createObjectURL(blob), pdf: blob.type === "application/pdf" });
        }}
      >
        Show the ID on file
      </Button>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
