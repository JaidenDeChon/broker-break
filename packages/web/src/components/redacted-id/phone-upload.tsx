import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CheckCircle2, Smartphone } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { type ApiError, api, type PhoneLink, type PhoneUploadInfo, useApi, useChange } from "../../lib/api";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { FormError, Input, Label } from "../ui/form";
import { QrCode } from "./qr-code";
import { RedactEditor } from "./redact-editor";

const closeLink = (id: string) => api(`/phone-upload/${id}`, { method: "DELETE" }).catch(() => undefined);

/**
 * "Use my phone": opens a one-time link for this person's redacted ID and
 * shows it as a QR code. The link works once, for a few minutes, on the
 * same Wi-Fi; closing the dialog closes it.
 */
export function PhoneUploadButton({ personId, displayName }: { personId: string; displayName: string }) {
  const client = useQueryClient();
  const info = useApi<PhoneUploadInfo>("/phone-upload");
  const [open, setOpen] = useState(false);
  const [link, setLink] = useState<PhoneLink | null>(null);
  const [received, setReceived] = useState(false);
  // The photo as taken, when the phone sent it here to be covered on this screen.
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const save = useChange((jpeg: Blob) => api(`/people/${personId}/id-document`, { method: "PUT", body: jpeg }));
  const make = useChange((h: string | undefined) =>
    api<PhoneLink>(`/people/${personId}/id-document/phone-link`, { method: "POST", body: h ? { host: h } : {} }),
  );
  const status = useApi<{ state: "waiting" | "received" | "photo" | "expired" }>(
    link && !received && !photo ? `/phone-upload/${link.id}` : null,
    { refetchInterval: 2000 },
  );
  const state = received ? "received" : status.data?.state;

  // What's open right now, for callbacks that land after the dialog has closed.
  const live = useRef<{ open: boolean; linkId: string | null }>({ open: false, linkId: null });
  live.current = { open, linkId: link?.id ?? null };

  useEffect(() => {
    if (state === "received" && !received) {
      setReceived(true);
      // The people list says whether an ID is on file.
      client.invalidateQueries({ queryKey: ["api"] });
    }
  }, [state, received, client]);

  // The phone sent the photo as taken: bring it here to cover. A fetch for a link that's
  // since closed or been replaced is ignored, success or failure.
  const linkId = link?.id;
  const photoArrived = state === "photo";
  useEffect(() => {
    if (!photoArrived || !linkId) return;
    const abort = new AbortController();
    fetch(`/api/phone-upload/${linkId}/photo`, { credentials: "same-origin", signal: abort.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error();
        const blob = await res.blob();
        if (live.current.linkId === linkId) setPhoto(blob);
      })
      .catch(() => {
        if (abort.signal.aborted || live.current.linkId !== linkId) return;
        // Don't leave the photo waiting on the computer if it can't be shown here.
        closeLink(linkId);
        setPhotoError("The photo from your phone couldn't be opened here. Make a new link and try again.");
      });
    return () => abort.abort();
  }, [photoArrived, linkId]);

  // Leaving the page with the dialog open closes the link too.
  useEffect(
    () => () => {
      if (live.current.linkId) closeLink(live.current.linkId);
    },
    [],
  );

  const start = (h?: string) => {
    setReceived(false);
    make.mutate(h, {
      // A link that arrives after the dialog closed is closed at once, so nothing stays open on the network.
      onSuccess: (l) => (live.current.open ? setLink(l) : closeLink(l.id)),
    });
  };
  const close = () => {
    if (link) closeLink(link.id);
    setOpen(false);
    setLink(null);
    setReceived(false);
    setPhoto(null);
    setPhotoError(null);
    make.reset();
    save.reset();
  };
  const saveCovered = (jpeg: Blob) =>
    save.mutate(jpeg, {
      onSuccess: () => {
        // Saved: the photo as taken is dropped from the computer's memory now.
        if (link) closeLink(link.id);
        setPhoto(null);
        setReceived(true);
      },
    });

  const ready = info.data?.available ? info.data : null;
  const notOn = info.data && (!info.data.available || (info.data.container && !info.data.host));

  // Opening the dialog makes a link as soon as the address is known.
  const autoStart = open && Boolean(ready?.host) && !link && !received && make.isIdle;
  // biome-ignore lint/correctness/useExhaustiveDependencies: start is a fresh closure each render; autoStart says when
  useEffect(() => {
    if (autoStart) start();
  }, [autoStart]);

  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        <Smartphone aria-hidden /> Use my phone
      </Button>
      <Dialog
        open={open}
        onClose={close}
        title={photo ? "Cover the private parts" : "Take the photo with your phone"}
        description={`For ${displayName}'s redacted ID`}
        className={photo ? "max-w-3xl" : undefined}
      >
        {notOn ? (
          <TurnOn />
        ) : photo ? (
          <RedactEditor file={photo} busy={save.isPending} onCancel={close} onDone={saveCovered} />
        ) : received ? (
          <div role="status" className="flex flex-col items-center gap-3 py-6 text-center">
            <CheckCircle2 aria-hidden className="size-10 text-primary" />
            <p className="font-medium">Got it. The redacted ID is saved and encrypted.</p>
            <Button onClick={close}>Done</Button>
          </div>
        ) : photoError && link ? (
          <div className="flex flex-col items-start gap-3">
            <p role="alert" className="text-sm text-destructive">
              {photoError}
            </p>
            <Button
              onClick={() => {
                setPhotoError(null);
                start(new URL(link.url).hostname);
              }}
              disabled={make.isPending}
            >
              Make a new link
            </Button>
          </div>
        ) : link && state !== "expired" ? (
          <div className="flex flex-col items-center gap-4">
            <QrCode value={link.url} label="QR code for the one-time upload link" />
            <ol className="list-decimal self-stretch pl-5 text-sm">
              <li>Make sure your phone is on the same Wi-Fi as this computer.</li>
              <li>Point your phone's camera at the code and open the link.</li>
              <li>
                Take a photo of the ID. Cover the number, address and barcode on the phone, or send it here to do it on
                this screen.
              </li>
            </ol>
            <p className="text-xs text-muted-foreground">
              The link works once, until {new Date(link.expiresAt).toLocaleTimeString([], { timeStyle: "short" })}. Or
              type it into your phone: <span className="font-mono break-all select-all">{link.url}</span>
            </p>
            <p role="status" className="text-sm text-muted-foreground">
              Waiting for the photo…
            </p>
            <AddressForm
              initial={new URL(link.url).hostname}
              onSubmit={start}
              busy={make.isPending}
              hint="Phone can't open it? Check this computer's address on your network."
            />
          </div>
        ) : link ? (
          <div className="flex flex-col items-start gap-3">
            <p className="text-sm">That link has expired or was replaced.</p>
            <Button onClick={() => start(new URL(link.url).hostname)} disabled={make.isPending}>
              Make a new link
            </Button>
          </div>
        ) : ready && !ready.host ? (
          <AddressForm
            initial=""
            onSubmit={start}
            busy={make.isPending}
            hint="Enter this computer's address on your Wi-Fi (like 192.168.1.20). Your network settings show it."
          />
        ) : (
          <p className="text-sm text-muted-foreground">{info.error ? info.error.message : "Making a link…"}</p>
        )}
        <FormError error={(make.error ?? save.error) as ApiError | null} />
      </Dialog>
    </>
  );
}

function AddressForm({
  initial,
  onSubmit,
  busy,
  hint,
}: {
  initial: string;
  onSubmit: (host: string) => void;
  busy: boolean;
  hint: string;
}) {
  const [value, setValue] = useState(initial);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (value.trim()) onSubmit(value.trim());
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-1 self-stretch">
      <Label htmlFor="phone-host" className="text-xs font-normal text-muted-foreground">
        {hint}
      </Label>
      <div className="flex gap-2">
        <Input
          id="phone-host"
          value={value}
          inputMode="decimal"
          autoComplete="off"
          onChange={(e) => setValue(e.target.value)}
          placeholder="192.168.1.20"
        />
        <Button type="submit" variant="outline" disabled={busy || !value.trim()}>
          Use this address
        </Button>
      </div>
    </form>
  );
}

function TurnOn() {
  return (
    <div className="flex flex-col gap-2 text-sm">
      <p>Adding an ID from a phone is turned off on this computer.</p>
      <p>
        Turn it on under{" "}
        <Link to="/settings" hash="computer" className="text-primary underline">
          Settings &gt; This computer
        </Link>
        . It takes a moment and keeps your data.
      </p>
      <p className="text-muted-foreground">
        Until then, send the photo to this computer another way (AirDrop, email to yourself, a cable) and choose it with
        "Choose a photo".
      </p>
    </div>
  );
}
