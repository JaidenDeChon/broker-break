import { useNavigate, useSearch } from "@tanstack/react-router";
import { useNames } from "../lib/people";
import { Label, Select } from "./ui/form";

/** "Show: everyone / one person", kept in the URL as ?person=. */
export function usePersonFilter() {
  const { person } = useSearch({ strict: false }) as { person?: string };
  return person;
}

export function PersonFilter() {
  const person = usePersonFilter();
  const navigate = useNavigate();
  const { people } = useNames();
  return (
    <div className="flex items-center gap-2">
      <Label htmlFor="person-filter">Show</Label>
      <Select
        id="person-filter"
        className="w-48"
        value={person ?? ""}
        onChange={(e) =>
          navigate({
            to: ".",
            search: (prev: Record<string, unknown>) => ({ ...prev, person: e.target.value || undefined }),
          })
        }
      >
        <option value="">Everyone</option>
        {people.map((p) => (
          <option key={p.id} value={p.id}>
            {p.displayName}
          </option>
        ))}
      </Select>
    </div>
  );
}
