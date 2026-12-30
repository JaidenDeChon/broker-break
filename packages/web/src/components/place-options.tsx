import type { Jurisdiction } from "../lib/api";

/** Everywhere someone can live, for a select: the US states, then other countries. */
export function PlaceOptions({ places }: { places: Jurisdiction[] }) {
  const options = (abroad: boolean) =>
    places
      .filter((p) => p.abroad === abroad)
      .map((p) => (
        <option key={p.code} value={p.code} disabled={!p.enabled}>
          {p.name}
          {p.enabled ? "" : " (not yet)"}
        </option>
      ));
  return (
    <>
      <optgroup label="United States">{options(false)}</optgroup>
      <optgroup label="Other countries">{options(true)}</optgroup>
    </>
  );
}
