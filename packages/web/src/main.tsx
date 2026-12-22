import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { Loading } from "./components/page";
import { type Session, useApi } from "./lib/api";
import { reloadIfNewBuild, watchForNewBuild } from "./lib/new-build";
import { client } from "./lib/query";
import { FirstRun, SignIn, Unlock } from "./pages/sign-in";
import { router } from "./router";

function Gate() {
  const session = useApi<Session>("/session");
  useEffect(() => watchForNewBuild(), []);
  // Signed out and back in (as after an update restarts the app): load the new dashboard if there is one.
  const signedIn = session.data?.signedIn;
  useEffect(() => {
    if (signedIn) void reloadIfNewBuild();
  }, [signedIn]);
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
