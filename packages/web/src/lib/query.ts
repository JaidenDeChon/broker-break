import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { ApiError } from "./api";

/**
 * A session that ended (expired, signed out, password changed) forgets
 * everything it loaded, decrypted details included, and shows sign-in.
 */
function onError(e: Error) {
  if (e instanceof ApiError && e.status === 401) endSession();
}

export const client: QueryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 15_000, retry: (n, e) => !(e instanceof ApiError) && n < 2 } },
  queryCache: new QueryCache({ onError }),
  mutationCache: new MutationCache({ onError }),
});

export function endSession() {
  client.removeQueries({ predicate: (q) => q.queryKey[1] !== "/session" });
  client.invalidateQueries({ queryKey: ["api", "/session"] });
}
