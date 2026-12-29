import { useMemo } from "react";
import type { Broker, Person } from "./api";
import { useApi } from "./api";

/** Names for ids: people and brokers are shown by name everywhere. */
export function useNames() {
  const people = useApi<Person[]>("/people");
  const brokers = useApi<Broker[]>("/brokers");
  // The same functions until the data changes, so they can be a hook's dependencies.
  return useMemo(() => {
    const personName = (id: string | null) =>
      (id && people.data?.find((p) => p.id === id)?.displayName) || (id ? "Someone removed" : "Household");
    const broker = (slug: string | null) => brokers.data?.find((b) => b.slug === slug);
    return { people: people.data ?? [], brokers: brokers.data ?? [], personName, broker };
  }, [people.data, brokers.data]);
}
