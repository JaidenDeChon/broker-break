import { Eraser, Undo2 } from "lucide-react";
import { type PointerEvent, useEffect, useRef, useState } from "react";
import { Button } from "../ui/button";
import { Checkbox, Label } from "../ui/form";

/**
 * Covers parts of an ID photo with black boxes, right in the browser, and
 * hands back a new JPEG. The boxes are burned into the pixels, and redrawing
 * the photo drops its metadata (like where it was taken), so the original
 * never leaves this device.
 */

type Box = { x: number; y: number; w: number; h: number };

/** Big enough for a site to read the name; small enough to upload quickly from a phone. */
const MAX_EDGE = 2000;
const MIN_BOX = 6;

/** The size a photo is worked on and sent at. */
const fit = (p: ImageBitmap) => {
  const scale = Math.min(1, MAX_EDGE / Math.max(p.width, p.height));
  return { width: Math.round(p.width * scale), height: Math.round(p.height * scale) };
};

/** Opens a photo, turned the way the camera meant (browsers apply the orientation tag). */
export async function loadPhoto(file: Blob): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new Error("This photo can't be opened here. Try a JPEG or PNG, or take a screenshot of it.");
  }
}

/** The photo at upload size, as a fresh JPEG: smaller, and without the camera's hidden details. */
export async function shrinkPhoto(file: Blob): Promise<Blob> {
  const photo = await loadPhoto(file);
  try {
    const c = document.createElement("canvas");
    Object.assign(c, fit(photo));
    c.getContext("2d")?.drawImage(photo, 0, 0, c.width, c.height);
    return await new Promise<Blob>((ok, fail) =>
      c.toBlob((b) => (b ? ok(b) : fail(new Error("The photo couldn't be prepared. Try again."))), "image/jpeg", 0.9),
    );
  } finally {
    photo.close();
  }
}

export function RedactEditor({
  file,
  onDone,
  onCancel,
  busy = false,
}: {
  file: Blob;
  onDone: (jpeg: Blob) => void;
  onCancel: () => void;
  busy?: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [photo, setPhoto] = useState<ImageBitmap | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [drawing, setDrawing] = useState<{ x0: number; y0: number; box: Box } | null>(null);
  const [covered, setCovered] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let opened: ImageBitmap | null = null;
    setPhoto(null);
    setBoxes([]);
    setCovered(false);
    setError(null);
    loadPhoto(file).then(
      (p) => {
        opened = p;
        if (cancelled) p.close();
        else setPhoto(p);
      },
      (e: Error) => !cancelled && setError(e.message),
    );
    return () => {
      cancelled = true;
      opened?.close();
    };
  }, [file]);

  const { width, height } = photo ? fit(photo) : { width: 0, height: 0 };

  // The canvas is the output: what's shown is exactly what's sent.
  useEffect(() => {
    const c = canvas.current;
    if (!c || !photo) return;
    const g = c.getContext("2d");
    if (!g) return;
    g.drawImage(photo, 0, 0, width, height);
    g.fillStyle = "#000";
    for (const b of drawing ? [...boxes, drawing.box] : boxes) g.fillRect(b.x, b.y, b.w, b.h);
  }, [photo, boxes, drawing, width, height]);

  // Pointer to photo pixels. The photo is fitted inside the element (it may be letterboxed), so map
  // against the drawn area, not the element's box.
  const at = (e: PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const shown = Math.min(r.width / width, r.height / height);
    const left = r.left + (r.width - width * shown) / 2;
    const top = r.top + (r.height - height * shown) / 2;
    const x = Math.max(0, Math.min(width, (e.clientX - left) / shown));
    const y = Math.max(0, Math.min(height, (e.clientY - top) / shown));
    return { x, y };
  };
  const span = (x0: number, y0: number, x: number, y: number): Box => ({
    x: Math.min(x0, x),
    y: Math.min(y0, y),
    w: Math.abs(x - x0),
    h: Math.abs(y - y0),
  });

  const save = () => {
    canvas.current?.toBlob(
      (b) => (b ? onDone(b) : setError("The photo couldn't be saved. Try again.")),
      "image/jpeg",
      0.9,
    );
  };

  if (error) {
    return (
      <div className="flex flex-col gap-3">
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
        <Button variant="outline" className="self-start" onClick={onCancel}>
          Choose another photo
        </Button>
      </div>
    );
  }
  if (!photo) return <p className="text-sm text-muted-foreground">Opening the photo…</p>;

  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm" id="redact-help">
        Drag across the <strong className="font-semibold">ID number</strong>, the{" "}
        <strong className="font-semibold">address</strong> and any <strong className="font-semibold">barcode</strong> to
        cover them. Leave the name and face showing.
      </p>
      <canvas
        ref={canvas}
        width={width}
        height={height}
        aria-label="The ID photo. Drag to cover a part of it with a black box."
        aria-describedby="redact-help"
        className="h-auto max-h-[60vh] w-auto max-w-full cursor-crosshair touch-none self-center rounded-lg border object-contain"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          const { x, y } = at(e);
          setDrawing({ x0: x, y0: y, box: { x, y, w: 0, h: 0 } });
        }}
        onPointerMove={(e) => {
          if (!drawing) return;
          const { x, y } = at(e);
          setDrawing({ ...drawing, box: span(drawing.x0, drawing.y0, x, y) });
        }}
        onPointerUp={() => {
          if (drawing && drawing.box.w >= MIN_BOX && drawing.box.h >= MIN_BOX) setBoxes([...boxes, drawing.box]);
          setDrawing(null);
        }}
        onPointerCancel={() => setDrawing(null)}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!boxes.length}
          onClick={() => setBoxes(boxes.slice(0, -1))}
        >
          <Undo2 aria-hidden /> Undo box
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={!boxes.length} onClick={() => setBoxes([])}>
          <Eraser aria-hidden /> Clear boxes
        </Button>
      </div>
      <div className="flex items-start gap-2">
        <Checkbox id="redact-covered" checked={covered} onChange={(e) => setCovered(e.target.checked)} />
        <Label htmlFor="redact-covered" className="font-normal">
          The ID number, address and barcode are covered{boxes.length ? "" : " (they were already blacked out)"}.
        </Label>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={!covered || busy} onClick={save}>
          {busy ? "Saving…" : "Save redacted ID"}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
