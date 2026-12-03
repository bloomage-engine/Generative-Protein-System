"use client";

import { Loader2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useWorkspaceApi, workspaceFileUrl, type ClientScope } from "@gps/transport-client";
import { cn } from "@/lib/utils";
import {
  delimiterFor,
  isDelimitedFile,
  isSpreadsheetFile,
  numericColumns,
  parseDelimited,
  sheetToTabular,
  type TabularData,
} from "@/lib/tabular";
import { Button } from "@/components/ui/button";
import { PlainTextRenderer } from "./PlainTextRenderer";

/**
 * The tabular preview: `.csv` / `.tsv` as a delimited grid, `.xlsx` as a sheet
 * picker over the same grid.
 *
 * Like the other specialist viewers it fetches its OWN bytes: the workspace
 * serves these as text (or `application/octet-stream` for a spreadsheet, which
 * the text hook would classify as binary). Parsing lives in `lib/tabular.ts`
 * (pure, Node-tested); this file only paints.
 *
 * Rows are WINDOWED: a 20k-row export must not put 20k `<tr>` in the DOM. The
 * spacer-row technique keeps a real `<table>` — so the header can be sticky and
 * the browser sizes the columns — while only the visible slice renders.
 */

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      sheets: { name: string; data: TabularData }[];
      /** The delimited source, for the "raw text" toggle (null for xlsx). */
      text: string | null;
    };

/** The viewer reads the file into memory; past this it points at the download. */
const VIEWER_MAX_BYTES = 64 * 1024 * 1024;
/** Row height the window math assumes (matches the `h-7` cells below). */
const ROW_HEIGHT = 28;
const OVERSCAN = 8;

function friendlyError(status: number): string {
  if (status === 404) return "This file no longer exists in the workspace.";
  if (status === 503) return "The workspace is not available in this deployment.";
  return `The workspace answered HTTP ${status}; the table could not be loaded.`;
}

/** Fetch the file's bytes, retrying the inline cap on the streaming variant. */
async function fetchBytes(
  api: string,
  path: string,
  scope: ClientScope,
  signal: AbortSignal,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; message: string }> {
  const attempt = (download: boolean): Promise<Response> =>
    fetch(workspaceFileUrl(api, path, download ? { download: true, scope } : { scope }), {
      signal,
    });
  let res = await attempt(false);
  if (res.status === 413) res = await attempt(true);
  if (!res.ok) return { ok: false, message: friendlyError(res.status) };
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > VIEWER_MAX_BYTES) {
    return {
      ok: false,
      message: `This file is larger than the ${Math.round(
        VIEWER_MAX_BYTES / (1024 * 1024),
      )} MB the viewer reads into memory — use the download link above instead.`,
    };
  }
  return { ok: true, bytes: new Uint8Array(await res.arrayBuffer()) };
}

/** Bytes → sheets. The spreadsheet reader is a lazy import (never in the chat bundle). */
async function toSheets(
  name: string,
  bytes: Uint8Array,
): Promise<{ sheets: { name: string; data: TabularData }[]; text: string | null }> {
  if (isSpreadsheetFile(name)) {
    const { default: readXlsxFile } = await import("read-excel-file/browser");
    // `bytes` is a fresh Uint8Array, so its buffer IS the whole file — passing
    // the view is what TS's BlobPart union dislikes, the buffer is exact.
    const sheets = await readXlsxFile(bytes.buffer as ArrayBuffer);
    return {
      sheets: sheets.map((sheet) => ({ name: sheet.sheet, data: sheetToTabular(sheet.data) })),
      text: null,
    };
  }
  const text = new TextDecoder("utf-8").decode(bytes);
  return {
    sheets: [{ name: name.split("/").pop() ?? name, data: parseDelimited(text, delimiterFor(name, text)) }],
    text,
  };
}

export function TableRenderer({ path, name }: { path: string; name: string }) {
  const { api, scope } = useWorkspaceApi();
  const { projectId, worktreeId = null } = scope;
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [sheetIndex, setSheetIndex] = useState(0);
  const [showRaw, setShowRaw] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setState({ status: "loading" });
    setSheetIndex(0);
    setShowRaw(false);
    void (async () => {
      try {
        const fetched = await fetchBytes(api, path, { projectId, worktreeId }, controller.signal);
        if (controller.signal.aborted) return;
        if (!fetched.ok) {
          setState({ status: "error", message: fetched.message });
          return;
        }
        const { sheets, text } = await toSheets(name, fetched.bytes);
        if (controller.signal.aborted) return;
        if (sheets.length === 0) {
          setState({ status: "error", message: "This spreadsheet has no sheets." });
          return;
        }
        setState({ status: "ready", sheets, text });
      } catch (err) {
        if (controller.signal.aborted) return;
        setState({ status: "error", message: err instanceof Error ? err.message : String(err) });
      }
    })();
    return () => controller.abort();
  }, [api, path, name, projectId, worktreeId]);

  if (state.status === "loading") {
    return (
      <div className="flex justify-center p-6">
        <Loader2 className="text-muted-foreground size-4 animate-spin" />
      </div>
    );
  }
  if (state.status === "error") {
    // A parse failure must not be a blank pane: the bytes are still text for
    // CSV/TSV, so the reader falls back to the raw view.
    return (
      <div className="flex flex-col gap-2 p-4">
        <p className="text-destructive text-xs">{state.message}</p>
        {isDelimitedFile(name) ? (
          <p className="text-muted-foreground text-xs">
            Open the download link above to inspect the file as text.
          </p>
        ) : null}
      </div>
    );
  }

  const sheet = state.sheets[Math.min(sheetIndex, state.sheets.length - 1)]!;
  const { data } = sheet;
  const empty = data.rows.length === 0 || data.columns === 0;
  const delimited = isDelimitedFile(name);

  return (
    <div data-slot="aui_table-preview" className="flex min-h-0 flex-1 flex-col">
      <div
        data-slot="aui_table-toolbar"
        className="text-muted-foreground flex h-9 shrink-0 items-center gap-3 border-b px-3 text-xs"
      >
        <span className="truncate">
          {empty ? "no rows" : `${data.rowCount.toLocaleString()} rows × ${data.columns} cols`}
          {data.truncated ? ` · first ${data.rows.length.toLocaleString()} shown` : ""}
        </span>
        {state.sheets.length > 1 ? (
          <label className="flex items-center gap-1">
            <span className="sr-only">Sheet</span>
            <select
              aria-label="Sheet"
              className="bg-background h-6 rounded border px-1 text-xs"
              value={String(sheetIndex)}
              onChange={(event) => setSheetIndex(Number(event.target.value))}
            >
              {state.sheets.map((entry, index) => (
                <option key={`${entry.name}-${index}`} value={String(index)}>
                  {entry.name}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <span className="truncate opacity-70">{sheet.name}</span>
        )}
        <span className="ml-auto" />
        {delimited ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-[11px]"
            onClick={() => setShowRaw((current) => !current)}
          >
            {showRaw ? "表格" : "原始文本"}
          </Button>
        ) : null}
      </div>
      {showRaw && state.text !== null ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <PlainTextRenderer content={state.text} />
        </div>
      ) : empty ? (
        <p className="text-muted-foreground p-4 text-sm">This file has no rows.</p>
      ) : (
        <TableGrid data={data} />
      )}
    </div>
  );
}

/** A sticky-header grid with only the visible row slice mounted. */
function TableGrid({ data }: { data: TabularData }) {
  const { rows, columns } = data;
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState({ scrollTop: 0, height: 600 });

  useEffect(() => {
    const element = scrollerRef.current;
    if (!element) return;
    const measure = (): void =>
      setViewport((current) =>
        current.height === element.clientHeight ? current : { ...current, height: element.clientHeight },
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const numeric = useMemo(() => numericColumns(rows, columns), [rows, columns]);

  // Column widths from a sample: enough to keep prose columns readable without
  // measuring every cell (a 20k-row file would cost a full layout).
  const widths = useMemo(() => {
    const sample = rows.slice(0, 200);
    return Array.from({ length: columns }, (_, column) => {
      let longest = 6;
      for (const row of sample) longest = Math.max(longest, (row[column] ?? "").length);
      return Math.min(40, longest);
    });
  }, [rows, columns]);

  // Row 0 is the header; the numbered body starts at row 2 (a spreadsheet's own
  // numbering, so a cell's row never shifts by the header).
  const header = rows[0] ?? [];
  const dataRows = Math.max(0, rows.length - 1);
  const start = Math.max(0, Math.floor(viewport.scrollTop / ROW_HEIGHT) - OVERSCAN);
  const visible = Math.ceil(viewport.height / ROW_HEIGHT) + OVERSCAN * 2;
  const end = Math.min(dataRows, start + visible);
  const body = rows.slice(1 + start, 1 + end);

  return (
    <div
      ref={scrollerRef}
      className="min-h-0 flex-1 overflow-auto"
      onScroll={(event) => {
        const scrollTop = event.currentTarget.scrollTop;
        setViewport((current) =>
          current.scrollTop === scrollTop ? current : { ...current, scrollTop },
        );
      }}
    >
      <table
        data-slot="aui_table"
        className="w-max min-w-full border-separate border-spacing-0 text-xs"
      >
        <thead>
          <tr>
            <th
              scope="col"
              className="bg-muted text-muted-foreground sticky top-0 z-10 w-10 border-r border-b px-2 py-1 text-right font-normal"
            >
              #
            </th>
            {header.map((value, column) => (
              <th
                key={column}
                scope="col"
                title={value}
                className={cn(
                  "bg-muted sticky top-0 z-10 max-w-80 truncate border-r border-b px-2 py-1 text-left font-medium",
                  numeric[column] ? "text-right" : "text-left",
                )}
                style={{ width: `${widths[column]}ch` }}
              >
                {value || "\u00a0"}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {start > 0 ? (
            <tr aria-hidden>
              <td colSpan={columns + 1} style={{ height: start * ROW_HEIGHT, padding: 0 }} />
            </tr>
          ) : null}
          {body.map((row, index) => {
            const rowNumber = start + index + 2;
            return (
              <tr key={rowNumber} className="hover:bg-muted/40">
                <th
                  scope="row"
                  className="text-muted-foreground bg-background sticky left-0 h-7 border-r border-b px-2 text-right font-normal tabular-nums"
                >
                  {rowNumber}
                </th>
                {row.map((value, column) => (
                  <td
                    key={column}
                    title={value}
                    className={cn(
                      "h-7 max-w-80 truncate border-r border-b px-2",
                      numeric[column] ? "text-right tabular-nums" : "text-left",
                    )}
                  >
                    {value}
                  </td>
                ))}
              </tr>
            );
          })}
          {end < dataRows ? (
            <tr aria-hidden>
              <td colSpan={columns + 1} style={{ height: (dataRows - end) * ROW_HEIGHT, padding: 0 }} />
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
}
