import { QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { ApiError, type Session, useApi } from "./lib/api";
import { FirstRun, SignIn } from "./pages/sign-in";
import { router } from "./router";

const client: QueryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 15_000, retry: (n, e) => !(e instanceof ApiError) && n < 2 } },
  // A session that ended (expired, signed out elsewhere, password changed) shows the sign-in page.
  queryCache: new QueryCache({
    onError: (e) => {
      if (e instanceof ApiError && e.status === 401) client.invalidateQueries({ queryKey: ["api", "/session"] });
    },
  }),
});

function Gate() {
  const session = useApi<Session>("/session");
  if (!session.data) return null;
  if (session.data.needsPassword) return <FirstRun />;
  if (!session.data.signedIn) return <SignIn />;
  return <RouterProvider router={router} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <Gate />
    </QueryClientProvider>
  </StrictMode>,
);
