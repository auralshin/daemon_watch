import type { CSSProperties, Key, ReactNode } from "react";
import { Empty, Skeleton } from "./basics.tsx";

export type Column<T> = {
  key: string;
  header: ReactNode;
  /** Cell content; defaults to String(row[key]). */
  render?: (row: T, index: number) => ReactNode;
  /** Numeric columns: right-aligned, monospace, tabular. */
  num?: boolean;
  align?: "left" | "right" | "center";
  width?: number | string;
  /** Keeps the column in view while the table scrolls sideways: "right" for row actions, "left" for the first column. */
  pin?: "left" | "right";
  className?: string;
};

export type TableProps<T> = {
  columns: Column<T>[];
  rows: readonly T[];
  rowKey: (row: T, index: number) => Key;
  /** 24px rows (default) or 28px. */
  density?: "dense" | "comfortable";
  onRowClick?: (row: T) => void;
  /** Tints a row: "up" | "down" | "warn" | "accent" | "guard". */
  rowTone?: (row: T) => "up" | "down" | "warn" | "accent" | "guard" | undefined;
  selectedKey?: Key | null;
  loading?: boolean;
  empty?: ReactNode;
  /** Scrolls the body with a sticky header when set. */
  maxHeight?: number | string;
  className?: string;
  style?: CSSProperties;
};

export function Table<T>({ columns, rows, rowKey, density = "dense", onRowClick, rowTone, selectedKey, loading, empty, maxHeight, className, style }: TableProps<T>) {
  return (
    <div className={`table-wrap ${className ?? ""}`} style={{ maxHeight, ...style }}>
      <table className={`table table-${density}`}>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} style={{ width: c.width, textAlign: c.align ?? (c.num ? "right" : "left") }} className={c.pin ? `pin-${c.pin} ${c.className ?? ""}` : c.className}>
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const k = rowKey(r, i);
            const tone = rowTone?.(r);
            return (
              <tr
                key={k}
                data-tone={tone}
                aria-selected={selectedKey === k || undefined}
                className={onRowClick ? "clickable" : undefined}
                onClick={onRowClick ? () => onRowClick(r) : undefined}
                onKeyDown={onRowClick ? (e) => e.key === "Enter" && onRowClick(r) : undefined}
                tabIndex={onRowClick ? 0 : undefined}
              >
                {columns.map((c) => (
                  <td key={c.key} style={{ textAlign: c.align ?? (c.num ? "right" : "left") }} className={`${c.num ? "num" : ""} ${c.pin ? `pin-${c.pin}` : ""} ${c.className ?? ""}`}>
                    {c.render ? c.render(r, i) : String((r as Record<string, unknown>)[c.key] ?? "")}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
      {loading && rows.length === 0 && <Skeleton rows={4} />}
      {!loading && rows.length === 0 && (empty ?? <Empty title="Nothing here yet" />)}
    </div>
  );
}
