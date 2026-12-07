import { Camera, CheckCircle2, ImagePlus, Monitor, Smartphone } from "lucide-react";
import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "../index.css";
import { Wordmark } from "../components/brand";
import { RedactedIdExplainer } from "../components/redacted-id/explainer";
import { RedactEditor, shrinkPhoto } from "../components/redacted-id/redact-editor";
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
  // Where the private parts get covered: on this phone, or on the computer's bigger screen.
  const [here, setHere] = useState(false);
  const [done, setDone] = useState<"saved" | "on-computer" | null>(null);
  const camera = useRef<HTMLInputElement>(null);
  const library = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (token) call<{ displayName: string }>("/api/link").then(setLink, (e: Error) => setError(e.message));
  }, []);

  const post = async (path: string, jpeg: Blob, then: "saved" | "on-computer") => {
    setBusy(true);
    setError(null);
    try {
      await call(path, { method: "POST", body: jpeg, headers: { "Content-Type": jpeg.type } });
      setDone(then);
      setFile(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const send = (jpeg: Blob) => post("/api/upload", jpeg, "saved");
  // Sent as taken (made smaller, and without the camera's hidden details) to be covered on the computer.
  const sendToComputer = async (f: Blob) => {
    // Busy from the first tap: shrinking a big photo takes a moment.
    setBusy(true);
    let small: Blob;
    try {
      small = await shrinkPhoto(f);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
      return;
    }
    await post("/api/photo", small, "on-computer");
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
        if (f) {
          setFile(f);
          setHere(false);
        }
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
              <p className="text-lg font-semibold">
                {done === "saved" ? "Sent. You can close this page." : "Sent to your computer."}
              </p>
              <p className="text-sm text-muted-foreground">
                {done === "saved"
                  ? "It's saved and encrypted on your computer. This link doesn't work anymore."
                  : "Cover the ID number, address and barcode there, then save. You can close this page."}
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
              {link && file && here ? (
                <RedactEditor file={file} busy={busy} onCancel={() => setFile(null)} onDone={send} />
              ) : link && file ? (
                <>
                  <p className="font-medium">Where do you want to cover the private parts?</p>
                  <Button className="h-12 text-base" disabled={busy} onClick={() => sendToComputer(file)}>
                    <Monitor aria-hidden /> {busy ? "Sending…" : "On my computer"}
                  </Button>
                  <p className="-mt-2 text-xs text-muted-foreground">
                    The photo goes to your computer over your Wi-Fi as it is. It's kept in memory only, never saved,
                    until you cover the parts and save there, close the window, or ten minutes pass.
                  </p>
                  <Button variant="outline" className="h-12 text-base" disabled={busy} onClick={() => setHere(true)}>
                    <Smartphone aria-hidden /> Here on my phone
                  </Button>
                  <Button variant="ghost" disabled={busy} onClick={() => setFile(null)}>
                    Choose a different photo
                  </Button>
                </>
              ) : link ? (
                <>
                  <RedactedIdExplainer />
                  <p className="text-sm text-muted-foreground">
                    Lay the ID flat in good light and fill the frame. Next, you'll cover the private parts, here or on
                    your computer.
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
