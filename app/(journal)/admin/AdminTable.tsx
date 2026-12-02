"use client";

import { ArrowUpDown } from "lucide-react";
import {
  columnVisibilityFeature,
  createSortedRowModel,
  rowSortingFeature,
  sortFns,
  tableFeatures,
  useTable,
  type ColumnDef,
  type RowData,
} from "@tanstack/react-table";
import type { ReactNode } from "react";
import { cn } from "@journal/lib/utils";

const features = tableFeatures({
  rowSortingFeature,
  columnVisibilityFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns,
});

export type AdminColumn<T extends RowData> = ColumnDef<typeof features, T>;

/**
 * The console's existing table look, with the journal's TanStack sorting
 * underneath: click a heading to sort, click again to reverse.
 */
export function AdminTable<T extends RowData>({
  columns,
  data,
  minWidth = 640,
  empty,
}: {
  columns: AdminColumn<T>[];
  data: T[];
  minWidth?: number;
  empty?: ReactNode;
}) {
  const table = useTable({ features, columns, data });

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm" style={{ minWidth }}>
        <thead className="border-b border-border text-[11px] uppercase tracking-[0.08em] text-muted-foreground">
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => (
                <th key={header.id} className="whitespace-nowrap px-3 py-2 font-medium">
                  {header.isPlaceholder ? null : header.column.getCanSort() ? (
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 hover:text-foreground"
                      onClick={(event) => header.column.getToggleSortingHandler()?.(event)}
                    >
                      <table.FlexRender header={header} />
                      <ArrowUpDown
                        className={cn("h-3 w-3", header.column.getIsSorted() && "text-foreground")}
                      />
                    </button>
                  ) : (
                    <table.FlexRender header={header} />
                  )}
                </th>
              ))}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => (
            <tr key={row.id} className="border-b border-border last:border-0">
              {row.getVisibleCells().map((cell) => (
                <td key={cell.id} className="whitespace-nowrap px-3 py-3 align-middle">
                  <table.FlexRender cell={cell} />
                </td>
              ))}
            </tr>
          ))}
          {table.getRowModel().rows.length === 0 && (
            <tr>
              <td
                colSpan={columns.length}
                className="px-3 py-6 text-center text-sm text-muted-foreground"
              >
                {empty ?? "Nothing to show."}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
