import { Link } from "@tanstack/react-router";
import { Mail } from "lucide-react";
import { threadKey, useMailThreads } from "../lib/mail";
import { Button } from "./ui/button";

/** "Emails": opens the person's thread with a site on the Email page. Shows only when there is one. */
export function EmailThreadLink({
  personId,
  broker,
  label = "Emails",
}: {
  personId: string | null | undefined;
  broker: string | null | undefined;
  label?: string;
}) {
  const mail = useMailThreads();
  if (!personId || !broker || !mail.has(personId, broker)) return null;
  return (
    <Button asChild size="sm" variant="ghost">
      <Link to="/email" search={{ thread: threadKey(personId, broker) }}>
        <Mail aria-hidden /> {label}
      </Link>
    </Button>
  );
}
