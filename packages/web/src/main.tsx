import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { Loading } from "./components/page";
import { type Session, useApi } from "./lib/api";
import { client } from "./lib/query";
import { FirstRun, SignIn, Unlock } from "./pages/sign-in";
import { router } from "./router";

function Gate() {
  const session = useApi<Session>("/session");
  if (!session.data) {
    return (
      <main className="p-8">
        <Loading error={session.error} />
      </main>
    );
  }
  if (session.data.locked) return <Unlock />;
  if (session.data.needsPassword) return <FirstRun />;
  if (!session.data.signedIn) return <SignIn hasPasskeys={session.data.hasPasskeys} />;
  return <RouterProvider router={router} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <Gate />
    </QueryClientProvider>
  </StrictMode>,
);
