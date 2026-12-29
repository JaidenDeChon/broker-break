import { useId, useRef } from "react";
import { api, type InboxSummary, type Person, useChange } from "../lib/api";
import { shortDate } from "../lib/utils";
import { Done } from "./integrations";
import { Button } from "./ui/button";
import { FormError } from "./ui/form";

/** A mail server's own certificate, for Proton Mail Bridge or a server at home that no public authority vouches for. */
export function InboxCertificate({
  person,
  saved,
  onSaved,
}: {
  person: Person;
  saved: InboxSummary["certificate"];
  onSaved: () => void;
}) {
  const uid = useId();
  const file = useRef<HTMLInputElement>(null);
  const path = `/people/${person.id}/mailbox/certificate`;
  const save = useChange(async (picked: File) =>
    api(path, { method: "PUT", body: { certificate: await picked.text() } }),
  );
  const remove = useChange(() => api(path, { method: "DELETE" }));
  return (
    <section aria-labelledby={`${uid}-h`} className="flex flex-col gap-2 text-sm">
      <h4 id={`${uid}-h`} className="flex items-center gap-2 font-medium">
        The server's certificate {saved ? <Done>Saved</Done> : null}
      </h4>
      <p className="text-muted-foreground">
        For Proton Mail Bridge, or your own server when its certificate can't be verified. In Bridge, it's under
        Settings &gt; Advanced settings &gt; Export TLS certificates: choose the file cert.pem, not the key.
      </p>
      {saved ? (
        <p className="break-all text-xs text-muted-foreground">
          Good until {shortDate(saved.validTo)}. Fingerprint {saved.fingerprint}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={save.isPending}
          onClick={() => file.current?.click()}
        >
          {saved ? "Choose another file" : "Choose the certificate file"}
        </Button>
        <input
          ref={file}
          type="file"
          accept=".pem,.crt,.cer"
          aria-label="The certificate file"
          hidden
          onChange={(e) => {
            const picked = e.target.files?.[0];
            e.target.value = "";
            if (picked) save.mutate(picked, { onSuccess: onSaved });
          }}
        />
        {saved ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={remove.isPending}
            onClick={() => remove.mutate(undefined, { onSuccess: onSaved })}
          >
            Remove it
          </Button>
        ) : null}
      </div>
      <FormError error={save.error ?? remove.error} />
    </section>
  );
}
