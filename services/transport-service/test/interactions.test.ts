import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeInteractionsForSelection,
  MolqlCompileError,
  UnsupportedStructureFormatError,
} from "../src/interactions.js";

/** One water molecule — enough to exercise parse → compile → compute → render. */
const WATER_PDB = [
  "HETATM    1  O   HOH A   1       0.000   0.000   0.000  1.00  0.00           O",
  "HETATM    2  H1  HOH A   1       0.957   0.000   0.000  1.00  0.00           H",
  "HETATM    3  H2  HOH A   1      -0.240   0.927   0.000  1.00  0.00           H",
  "END",
  "",
].join("\n");

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

test("rejects a file name that is not a structure format", async () => {
  await assert.rejects(
    computeInteractionsForSelection({ fileName: "notes.txt", data: bytes(""), molql: "(sel.atom.all)" }),
    UnsupportedStructureFormatError,
  );
});

test("rejects an invalid MolQL expression against a parsed structure", async () => {
  await assert.rejects(
    computeInteractionsForSelection({
      fileName: "water.pdb",
      data: bytes(WATER_PDB),
      molql: "(sel.atom.",
    }),
    MolqlCompileError,
  );
});

test("a valid selection returns a well-formed (possibly empty) table", async () => {
  const result = await computeInteractionsForSelection({
    fileName: "water.pdb",
    data: bytes(WATER_PDB),
    molql: "(sel.atom.all)",
  });
  assert.equal(result.target, "(sel.atom.all)");
  assert.ok(Array.isArray(result.rows));
  assert.equal(result.truncated, false);
  assert.match(result.table, /\| Interaction \| From \| To \| Distance \(Å\) \|/);
});

/**
 * mmCIF is a LIST of data blocks, and the trajectory builder takes ONE frame.
 * Handing it the whole file used to fail inside molstar (`Cannot read
 * properties of undefined (reading 'atom_site')`), so every mmCIF-backed tool
 * answered a bare "Internal Server Error" — PDB-only tests never saw it.
 */
const WATER_CIF = [
  "data_test",
  "loop_",
  "_atom_site.group_PDB",
  "_atom_site.id",
  "_atom_site.type_symbol",
  "_atom_site.label_atom_id",
  "_atom_site.label_alt_id",
  "_atom_site.label_comp_id",
  "_atom_site.label_asym_id",
  "_atom_site.label_entity_id",
  "_atom_site.label_seq_id",
  "_atom_site.pdbx_PDB_ins_code",
  "_atom_site.Cartn_x",
  "_atom_site.Cartn_y",
  "_atom_site.Cartn_z",
  "_atom_site.occupancy",
  "_atom_site.B_iso_or_equiv",
  "_atom_site.auth_seq_id",
  "_atom_site.auth_comp_id",
  "_atom_site.auth_asym_id",
  "_atom_site.auth_atom_id",
  "_atom_site.pdbx_PDB_model_num",
  "HETATM 1 O O . HOH A 1 . ? 0.000 0.000 0.000 1.00 0.00 1 HOH A O 1",
  "HETATM 2 H H1 . HOH A 1 . ? 0.957 0.000 0.000 1.00 0.00 1 HOH A H1 1",
  "HETATM 3 H H2 . HOH A 1 . ? -0.240 0.927 0.000 1.00 0.00 1 HOH A H2 1",
  "#",
  "",
].join("\n");

test("an mmCIF file is parsed from its first data block", async () => {
  const result = await computeInteractionsForSelection({
    fileName: "water.cif",
    data: bytes(WATER_CIF),
    molql: "(sel.atom.all)",
  });
  assert.equal(result.target, "(sel.atom.all)");
  assert.match(result.table, /\| Interaction \| From \| To \| Distance \(Å\) \|/);
});
