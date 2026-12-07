import { Camera, CheckCircle2, ImagePlus } from "lucide-react";
import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "../index.css";
import { Wordmark } from "../components/brand";
import { RedactedIdExplainer } from "../components/redacted-id/explainer";
import { RedactEditor } from "../components/redacted-id/redact-editor";
import { Button } from "../components/ui/button";
import { Card, CardContent } from "../components/ui/card";

/**
 * The page a phone opens from the dashboard's QR code. Its one-time code is
 * in the #fragment, which the browser never sends in a request line; the
 * page passes it in a header to the phone server's two calls.
 */

const token = location.hash.slice(1);
// Keep the code out of the address bar and history once it's read.
if (token) history.replaceState(null, "", location.pathname);

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { ...init, headers: { ...init.headers, "X-Upload-Token": token } });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message ?? "Something went wrong. Try again.");
  return data as T;
}

function PhoneUpload() {
  const [link, setLink] = useState<{ displayName: string } | null>(null);
  const [error, setError] = useState<string | null>(
    token ? null : "This link is missing its code. Scan the QR code again.",
  );
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const camera = useRef<HTMLInputElement>(null);
  const library = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (token) call<{ displayName: string }>("/api/link").then(setLink, (e: Error) => setError(e.message));
  }, []);

  const send = async (jpeg: Blob) => {
    setBusy(true);
    setError(null);
    try {
      await call("/api/upload", { method: "POST", body: jpeg, headers: { "Content-Type": jpeg.type } });
      setDone(true);
      setFile(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const input = (ref: typeof camera, capture: boolean) => (
    <input
      ref={ref}
      type="file"
      // Listing only these makes iPhones convert HEIC photos to JPEG.
      accept="image/jpeg,image/png,image/webp"
      capture={capture ? "environment" : undefined}
      className="sr-only"
      tabIndex={-1}
      aria-hidden
      onChange={(e) => {
        const f = e.target.files?.[0];
        if (f) setFile(f);
        e.target.value = "";
      }}
    />
  );

  return (
    <main className="mx-auto flex min-h-dvh max-w-lg flex-col gap-4 p-4">
      <Wordmark className="h-7 self-start" />
      <Card>
        <CardContent className="flex flex-col gap-4 p-5">
          {done ? (
            <div role="status" className="flex flex-col items-center gap-3 py-6 text-center">
              <CheckCircle2 aria-hidden className="size-12 text-primary" />
              <p className="text-lg font-semibold">Sent. You can close this page.</p>
              <p className="text-sm text-muted-foreground">
                It's saved and encrypted on your computer. This link doesn't work anymore.
              </p>
            </div>
          ) : (
            <>
              <h1 className="text-xl font-semibold tracking-tight">
                {link ? `Add a redacted ID for ${link.displayName}` : "Add a redacted ID"}
              </h1>
              {error ? (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              ) : null}
              {link && file ? (
                <RedactEditor file={file} busy={busy} onCancel={() => setFile(null)} onDone={send} />
              ) : link ? (
                <>
                  <RedactedIdExplainer />
                  <p className="text-sm text-muted-foreground">
                    Lay the ID flat in good light and fill the frame. Next, you'll cover the private parts before
                    anything is sent.
                  </p>
                  <Button className="h-12 text-base" onClick={() => camera.current?.click()}>
                    <Camera aria-hidden /> Take a photo
                  </Button>
                  <Button variant="outline" className="h-12 text-base" onClick={() => library.current?.click()}>
                    <ImagePlus aria-hidden /> Choose from my photos
                  </Button>
                  {input(camera, true)}
                  {input(library, false)}
                </>
              ) : error ? null : (
                <p className="text-sm text-muted-foreground">Checking the link…</p>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PhoneUpload />
  </StrictMode>,
);
