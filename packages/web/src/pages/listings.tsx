import {
  type ColumnDef,
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getSortedRowModel,
  type SortingState,
  useReactTable,
} from "@tanstack/react-table";
import { ArrowDown, ArrowUp } from "lucide-react";
import { useMemo, useState } from "react";
import { ListingDrawer, useOpenListing } from "../components/listing-drawer";
import { Loading, Page } from "../components/page";
import { PersonFilter, usePersonFilter } from "../components/person-filter";
import { Badge } from "../components/ui/badge";
import { Input, Label, Select } from "../components/ui/form";
import { Table, Td, Th } from "../components/ui/table";
import { type Listing, useListings } from "../lib/api";
import { useStages } from "../lib/autopilot";
import { laneOf } from "../lib/lanes";
import { useNames } from "../lib/people";
import { humanize, shortDate } from "../lib/utils";

type Row = Listing & { domain: string; person: string };

export function ListingsPage() {
  const person = usePersonFilter();
  const listings = useListings(person);
  const { personName, broker } = useNames();
  const open = useOpenListing();
  const { label } = useStages();
  const [sorting, setSorting] = useState<SortingState>([{ id: "lastSeen", desc: true }]);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");

  // Kept between renders: rows that are new each time make the table reset itself, which renders again, without end.
  const rows = useMemo<Row[]>(
    () =>
      (listings.data ?? [])
        .filter((l) => !status || l.status === status)
        .map((l) => ({ ...l, domain: broker(l.broker)?.domain ?? l.broker, person: personName(l.personId) })),
    [listings.data, status, broker, personName],
  );

  const columns = useMemo<ColumnDef<Row>[]>(
    () => [
      { accessorKey: "domain", header: "Site" },
      { accessorKey: "person", header: "Person" },
      {
        accessorKey: "status",
        header: "Status",
        cell: ({ row }) => <Badge className={laneOf(row.original.status)?.color}>{label[row.original.status]}</Badge>,
      },
      {
        id: "matched",
        accessorFn: (r) => r.matched.map(humanize).join(", "),
        header: "Matched on",
        enableSorting: false,
      },
      {
        accessorKey: "confidence",
        header: "Confidence",
        cell: ({ getValue }) => (getValue() == null ? "—" : `${getValue()}%`),
      },
      { accessorKey: "firstSeen", header: "First seen", cell: ({ getValue }) => shortDate(getValue() as string) },
      { accessorKey: "lastSeen", header: "Last seen", cell: ({ getValue }) => shortDate(getValue() as string) },
    ],
    [label],
  );

  const table = useReactTable({
    data: rows,
    columns,
    state: { sorting, globalFilter: search },
    onSortingChange: setSorting,
    onGlobalFilterChange: setSearch,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
  });

  return (
    <Page title="Listings" intro="Every listing found, for every person and site." actions={<PersonFilter />}>
      <div className="flex flex-wrap items-end gap-4">
        <div className="flex flex-col gap-1">
          <Label htmlFor="listing-search">Search</Label>
          <Input
            id="listing-search"
            className="w-64"
            placeholder="Site, person or field"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="listing-status">Status</Label>
          <Select id="listing-status" className="w-56" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">Any</option>
            {Object.entries(label).map(([value, words]) => (
              <option key={value} value={value}>
                {words}
              </option>
            ))}
          </Select>
        </div>
        <p className="ml-auto text-sm text-muted-foreground" aria-live="polite">
          {table.getRowModel().rows.length} of {listings.data?.length ?? 0}
        </p>
      </div>
      {!listings.data ? (
        <Loading error={listings.error} />
      ) : (
        <Table>
          <thead>
            {table.getHeaderGroups().map((g) => (
              <tr key={g.id}>
                {g.headers.map((h) => {
                  const sorted = h.column.getIsSorted();
                  return (
                    <Th
                      key={h.id}
                      aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}
                    >
                      {h.column.getCanSort() ? (
                        <button
                          type="button"
                          className="inline-flex cursor-pointer items-center gap-1"
                          onClick={h.column.getToggleSortingHandler()}
                        >
                          {flexRender(h.column.columnDef.header, h.getContext())}
                          {sorted === "asc" ? <ArrowUp className="size-3" aria-hidden /> : null}
                          {sorted === "desc" ? <ArrowDown className="size-3" aria-hidden /> : null}
                        </button>
                      ) : (
                        flexRender(h.column.columnDef.header, h.getContext())
                      )}
                    </Th>
                  );
                })}
                <Th>
                  <span className="sr-only">Open</span>
                </Th>
              </tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.map((r) => (
              <tr key={r.id} className="hover:bg-muted">
                {r.getVisibleCells().map((c) => (
                  <Td key={c.id}>{flexRender(c.column.columnDef.cell, c.getContext())}</Td>
                ))}
                <Td>
                  <button
                    type="button"
                    className="cursor-pointer text-primary underline"
                    onClick={() => open(r.original.id)}
                  >
                    Details
                    <span className="sr-only">
                      {" "}
                      for {r.original.domain}, {r.original.person}
                    </span>
                  </button>
                </Td>
              </tr>
            ))}
            {table.getRowModel().rows.length === 0 ? (
              <tr>
                <Td colSpan={columns.length + 1} className="text-muted-foreground">
                  No listings match.
                </Td>
              </tr>
            ) : null}
          </tbody>
        </Table>
      )}
      <ListingDrawer />
    </Page>
  );
}
