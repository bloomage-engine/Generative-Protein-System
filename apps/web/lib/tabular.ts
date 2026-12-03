/**
 * Tabular preview codec: delimited text (CSV / TSV / semicolon exports) and
 * spreadsheet sheets (`.xlsx`) reduced to the same plain grid the table
 * renderer draws.
 *
 * Pure and Node-testable: the renderer only fetches bytes and paints. Parsing
 * rules live here because they are the part that silently gets a file wrong —
 * an embedded newline in a quoted cell, a quoted quote, a ragged row, a
 * semicolon export from a German Excel, a date cell that is really a Date.
 */

/** The row/column ceilings a preview reads (the file itself may be larger). */
export const TABLE_MAX_ROWS = 20_000;
export const TABLE_MAX_COLUMNS = 200;

/** A printable grid plus what the parser had to drop to produce it. */
export interface TabularData {
  /** Padded to `columns` width; already stringified. */
  rows: string[][];
  columns: number;
  /** Rows present in the source (before {@link TABLE_MAX_ROWS}). */
  rowCount: number;
  /** True when rows/columns were cut: the preview shows what fits. */
  truncated: boolean;
}

/** `.tsv`/`.tab` are tab-separated; `.csv` is sniffed (Excel exports `;`). */
export function isDelimitedFile(name: string): boolean {
  const ext = extensionOf(name);
  return ext === "csv" || ext === "tsv" || ext === "tab" || ext === "dsv";
}

/** Binary spreadsheets: a text source view is meaningless for these. */
export function isSpreadsheetFile(name: string): boolean {
  const ext = extensionOf(name);
  return ext === "xlsx" || ext === "xlsm";
}

/** Name-based routing: the workspace mime map does not distinguish these. */
export function isTabularFile(name: string): boolean {
  return isDelimitedFile(name) || isSpreadsheetFile(name);
}

function extensionOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf(".");
  return dot < 0 ? "" : base.slice(dot + 1).toLowerCase();
}

/**
 * The delimiter a file uses. `.tsv`/`.tab` are authoritative; `.csv` is sung
 * from the first lines because a semicolon-separated export is common outside
 * en-US locales and would otherwise collapse into one column.
 */
export function delimiterFor(name: string, text: string): string {
  const ext = extensionOf(name);
  if (ext === "tsv" || ext === "tab") return "\t";
  return sniffDelimiter(text);
}

/** Count each candidate outside quoted regions on the first few lines. */
export function sniffDelimiter(text: string): string {
  const sample = text.slice(0, 64 * 1024);
  const counts = new Map<string, number>([
    [",", 0],
    ["\t", 0],
    [";", 0],
    ["|", 0],
  ]);
  let quoted = false;
  let lines = 0;
  for (let i = 0; i < sample.length; i += 1) {
    const ch = sample[i]!;
    if (ch === '"') {
      if (quoted && sample[i + 1] === '"') {
        i += 1;
        continue;
      }
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (ch === "\n") {
      lines += 1;
      if (lines >= 20) break;
      continue;
    }
    if (counts.has(ch)) counts.set(ch, counts.get(ch)! + 1);
  }
  let best = ",";
  let bestCount = 0;
  for (const [delimiter, count] of counts) {
    if (count > bestCount) {
      best = delimiter;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Parse delimited text (RFC 4180 semantics: quoted cells may hold delimiters,
 * newlines and doubled quotes; CRLF and LF are both row breaks) into a grid.
 *
 * Fully empty lines are skipped — exported CSV commonly ends with one and
 * showing a blank last row looks like missing data. A row that is short is
 * padded, a long one is cut to the widest row seen up to the column ceiling.
 */
export function parseDelimited(
  text: string,
  delimiter: string,
  options: { maxRows?: number; maxColumns?: number } = {},
): TabularData {
  const maxRows = options.maxRows ?? TABLE_MAX_ROWS;
  const maxColumns = options.maxColumns ?? TABLE_MAX_COLUMNS;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let rowCount = 0;
  let truncated = false;

  const endCell = (): void => {
    if (row.length < maxColumns) row.push(cell);
    else truncated = true;
    cell = "";
  };
  const endRow = (): void => {
    endCell();
    const empty = row.length === 1 && row[0] === "";
    if (!empty) {
      rowCount += 1;
      if (rows.length < maxRows) rows.push(row);
      else truncated = true;
    }
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell === "") {
      quoted = true;
      continue;
    }
    if (ch === delimiter) {
      endCell();
      continue;
    }
    if (ch === "\r") continue;
    if (ch === "\n") {
      endRow();
      // Stop early once enough rows are collected; keep scanning only to know
      // whether the file was truncated (cheap: just count the rest of the lines).
      if (rows.length >= maxRows) {
        for (let j = i + 1; j < text.length; j += 1) {
          if (text[j] === "\n") rowCount += 1;
        }
        truncated = true;
        break;
      }
      continue;
    }
    cell += ch;
  }
  if (!quoted && (cell !== "" || row.length > 0)) endRow();

  const columns = Math.min(
    maxColumns,
    rows.reduce((widest, current) => Math.max(widest, current.length), 0),
  );
  const padded = rows.map((current) => {
    if (current.length === columns) return current;
    const next = current.slice(0, columns);
    while (next.length < columns) next.push("");
    return next;
  });
  return { rows: padded, columns, rowCount: Math.max(rowCount, padded.length), truncated };
}

/** One spreadsheet cell as text: never `[object Object]`, never a raw float tail. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (value instanceof Date) {
    const iso = value.toISOString();
    const midnight = iso.endsWith("T00:00:00.000Z");
    return midnight ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
  }
  return String(value);
}

/**
 * Reduce a spreadsheet sheet (`read-excel-file` rows) to the same grid. Ragged
 * rows are padded, the row/column ceilings apply, and every cell is stringified
 * so the renderer has one code path.
 */
export function sheetToTabular(
  rows: readonly (readonly unknown[])[],
  options: { maxRows?: number; maxColumns?: number } = {},
): TabularData {
  const maxRows = options.maxRows ?? TABLE_MAX_ROWS;
  const maxColumns = options.maxColumns ?? TABLE_MAX_COLUMNS;
  const source = rows.slice(0, maxRows);
  const truncated = rows.length > source.length;
  const columns = Math.min(
    maxColumns,
    source.reduce((widest, current) => Math.max(widest, current.length), 0),
  );
  const grid = source.map((current) => {
    const cells: string[] = [];
    for (let i = 0; i < columns; i += 1) cells.push(cellText(current[i]));
    return cells;
  });
  return { rows: grid, columns, rowCount: rows.length, truncated };
}

/**
 * Which columns are numeric (right-aligned, so a column of numbers reads as a
 * column). An empty column is not numeric; a column with any non-numeric cell
 * is not numeric.
 */
export function numericColumns(rows: readonly (readonly string[])[], columns: number): boolean[] {
  const numeric = Array.from({ length: columns }, () => true);
  const seen = Array.from({ length: columns }, () => false);
  const number = /^[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[eE][-+]?\d+)?%?$/;
  // Row 0 is the header: a title is never a number.
  for (let r = 1; r < rows.length; r += 1) {
    const row = rows[r]!;
    for (let c = 0; c < columns; c += 1) {
      const value = (row[c] ?? "").trim();
      if (value === "") continue;
      seen[c] = true;
      if (!number.test(value)) numeric[c] = false;
    }
  }
  return numeric.map((isNumber, index) => isNumber && seen[index] === true);
}
