import type { Broker, Person } from "./api";
import { useApi } from "./api";

/** Names for ids: people and brokers are shown by name everywhere. */
export function useNames() {
  const people = useApi<Person[]>("/people");
  const brokers = useApi<Broker[]>("/brokers");
  const personName = (id: string | null) =>
    (id && people.data?.find((p) => p.id === id)?.displayName) || (id ? "Someone removed" : "Household");
  const broker = (slug: string | null) => brokers.data?.find((b) => b.slug === slug);
  return { people: people.data ?? [], brokers: brokers.data ?? [], personName, broker };
}
