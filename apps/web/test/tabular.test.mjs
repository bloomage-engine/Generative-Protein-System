/**
 * The tabular preview's parser rules — the part that silently gets a file wrong.
 *
 * Real exports are quoted, ragged, CRLF, semicolon-separated and occasionally
 * end with a blank line; the table must still read as the user's spreadsheet.
 * Pure Node (type stripping), no browser needed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cellText,
  delimiterFor,
  isDelimitedFile,
  isSpreadsheetFile,
  isTabularFile,
  numericColumns,
  parseDelimited,
  sheetToTabular,
  sniffDelimiter,
} from "../lib/tabular.ts";

test("csv: comma-delimited rows, first row is the header", () => {
  const data = parseDelimited("gene,score\ntrpA,0.92\nhisB,0.11", ",");
  assert.deepEqual(data.rows, [
    ["gene", "score"],
    ["trpA", "0.92"],
    ["hisB", "0.11"],
  ]);
  assert.equal(data.columns, 2);
  assert.equal(data.rowCount, 3);
  assert.equal(data.truncated, false);
});

test("quoted cells keep their comma and doubled quotes", () => {
  const data = parseDelimited('name,note\n"Smith, J.","says ""hi"""', ",");
  assert.deepEqual(data.rows[1], ["Smith, J.", 'says "hi"']);
});

test("a quoted newline stays inside its cell", () => {
  const data = parseDelimited('id,memo\n1,"line one\nline two"\n2,ok', ",");
  assert.equal(data.rows.length, 3);
  assert.equal(data.rows[1][1], "line one\nline two");
  assert.deepEqual(data.rows[2], ["2", "ok"]);
});

test("CRLF and a trailing newline do not create phantom rows", () => {
  const data = parseDelimited("a,b\r\n1,2\r\n", ",");
  assert.deepEqual(data.rows, [
    ["a", "b"],
    ["1", "2"],
  ]);
});

test("blank lines are skipped (exported csv ends with one)", () => {
  const data = parseDelimited("a,b\n\n1,2\n\n", ",");
  assert.deepEqual(data.rows, [
    ["a", "b"],
    ["1", "2"],
  ]);
});

test("ragged rows are padded to the WIDEST row", () => {
  const data = parseDelimited("a,b,c\n1,2\n3,4,5,6", ",");
  assert.deepEqual(data.rows, [
    ["a", "b", "c", ""],
    ["1", "2", "", ""],
    ["3", "4", "5", "6"],
  ]);
  assert.equal(data.columns, 4);
});

test("row and column ceilings report truncation", () => {
  const data = parseDelimited("a,b\n1,2\n3,4\n5,6", ",", { maxRows: 2 });
  assert.equal(data.rows.length, 2);
  assert.equal(data.truncated, true);
  assert.ok(data.rowCount > data.rows.length);

  const narrow = parseDelimited("a,b,c\n1,2,3", ",", { maxColumns: 2 });
  assert.equal(narrow.columns, 2);
  assert.equal(narrow.truncated, true);
});

test("tsv is tab-delimited; csv sniffs a semicolon export", () => {
  assert.equal(delimiterFor("data.tsv", "a\tb\n1\t2"), "\t");
  assert.equal(delimiterFor("data.tab", "a\tb"), "\t");
  assert.equal(delimiterFor("legacy.csv", "a;b;c\n1;2;3\n4;5;6"), ";");
  assert.equal(sniffDelimiter("a,b,c\n1,2,3"), ",");
  // A comma inside a quoted cell must not outvote the real delimiter.
  assert.equal(sniffDelimiter('"a,b,c,d,e";f\n1;2'), ";");
});

test("names route to the table kind, and only xlsx loses its source view", () => {
  for (const name of ["d.csv", "D.TSV", "x.tab", "book.xlsx", "book.XLSM"]) {
    assert.equal(isTabularFile(name), true, name);
  }
  assert.equal(isTabularFile("notes.md"), false);
  assert.equal(isDelimitedFile("d.csv"), true);
  assert.equal(isSpreadsheetFile("book.xlsx"), true);
  assert.equal(isSpreadsheetFile("d.csv"), false);
});

test("spreadsheet cells are stringified without [object Object] or float tails", () => {
  assert.equal(cellText(null), "");
  assert.equal(cellText("text"), "text");
  assert.equal(cellText(0.1 + 0.2), "0.30000000000000004");
  assert.equal(cellText(42), "42");
  assert.equal(cellText(true), "TRUE");
  assert.equal(cellText(new Date("2026-12-03T00:00:00.000Z")), "2026-12-03");
  assert.equal(cellText(new Date("2026-12-03T08:30:00.000Z")), "2026-12-03 08:30");
});

test("a sheet becomes the same padded grid as a delimited file", () => {
  const data = sheetToTabular([
    ["gene", "score", "note"],
    ["trpA", 0.92, null],
    ["hisB"],
  ]);
  assert.deepEqual(data.rows, [
    ["gene", "score", "note"],
    ["trpA", "0.92", ""],
    ["hisB", "", ""],
  ]);
  assert.equal(data.columns, 3);
});

test("numeric columns are right-aligned, mixed/empty ones are not", () => {
  const rows = [
    ["gene", "score", "note", "empty"],
    ["trpA", "0.92", "first", ""],
    ["hisB", "1,200", "2", ""],
  ];
  assert.deepEqual(numericColumns(rows, 4), [false, true, false, false]);
});
