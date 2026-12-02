import { test } from "node:test";
import assert from "node:assert/strict";
import { applyMolqlSelection, MolqlError } from "../src/molql.js";
import { loadStructure, pdb, residue } from "./structure-fixture.js";
import type { Structure } from "molstar/lib/mol-model/structure";

/**
 * A selection that matches nothing must never be APPLIED: `selectOnly` on an
 * empty loci silently clears the selection, and `focusLoci` then fits a
 * zero-radius sphere at the world origin — the camera dives into the protein
 * and nothing is highlighted, with no error anywhere.
 */
async function loadStructureFixture(): Promise<Structure> {
  return loadStructure(pdb([residue("LYS", "A", 1, 0), residue("ALA", "A", 2, 3.5)]));
}

interface StubTarget {
  readonly structure: Structure;
  select: () => void;
  highlight: () => void;
  focus: () => void;
}

function stubTarget(structure: Structure): { target: StubTarget; calls: string[] } {
  const calls: string[] = [];
  return {
    target: {
      structure,
      select: () => calls.push("select"),
      highlight: () => calls.push("highlight"),
      focus: () => calls.push("focus"),
    },
    calls,
  };
}

test("a matching selection is selected and focused once", async () => {
  const { target, calls } = stubTarget(await loadStructureFixture());
  const loci = await applyMolqlSelection(`(sel.atom.res (= atom.resname LYS))`, { target });
  assert.ok(loci.elements.length > 0);
  assert.deepEqual(calls, ["select", "focus"]);
});

test("a selection that matches no atoms reports EMPTY and touches nothing", async () => {
  const { target, calls } = stubTarget(await loadStructureFixture());
  await assert.rejects(
    () => applyMolqlSelection(`(sel.atom.res (= atom.resname TRP))`, { target }),
    (err: unknown) => err instanceof MolqlError && err.code === "EMPTY",
  );
  // The critical part: no select (which would CLEAR the highlight) and no
  // focus (which would throw the camera at the origin).
  assert.deepEqual(calls, []);
});

test("highlight mode is refused for an empty selection too", async () => {
  const { target, calls } = stubTarget(await loadStructureFixture());
  await assert.rejects(
    () => applyMolqlSelection(`(sel.atom.res (= atom.resname TRP))`, { target, mode: "highlight" }),
    (err: unknown) => err instanceof MolqlError && err.code === "EMPTY",
  );
  assert.deepEqual(calls, []);
});

test("an invalid expression still reports COMPILE", async () => {
  const { target } = stubTarget(await loadStructureFixture());
  await assert.rejects(
    () => applyMolqlSelection(`(sel.atom.nope foo)`, { target }),
    (err: unknown) => err instanceof MolqlError && err.code === "COMPILE",
  );
});
