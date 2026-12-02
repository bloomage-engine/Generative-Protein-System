"use client";

import { toast } from "sonner";
import { MolqlError, MOLQL_TOOL_NAME } from "@gps/molstar-viewer/directive";
import { activeStructurePath, useStudioStore } from "@/store/studio-store";
import { registerAction } from "./registry";

/**
 * The `molql` tool handler: parse the tool's JSON result and apply it to the
 * viewer for the structure file the user is CURRENTLY VIEWING.
 *
 * The agent's `molql` carries no file path — it means "the structure currently
 * open" — so the frontend is the authority on which file that is:
 * `activeStructurePath`. When no structure file is being viewed the selection
 * cannot be applied, so we surface a toast instead of silently doing nothing
 * (or drawing on a hidden tab).
 *
 * `@gps/molstar-viewer` (and molstar with it) is imported DYNAMICALLY
 * so the multi-megabyte viewer only loads when a `molql` result actually
 * arrives — never as part of the chat bundle.
 */
registerAction(MOLQL_TOOL_NAME, async (payload) => {
  const { applyMolqlToolResult, getMolqlViewer } = await import("@gps/molstar-viewer");
  const path = activeStructurePath(useStudioStore.getState());
  const target = path ? getMolqlViewer(path) : null;
  if (!target) {
    toast.error("Open a structure file to apply this selection", {
      description: path
        ? `The viewer for “${path}” is not ready yet.`
        : "Open the structure file you want to operate on (e.g. a .pdb or .cif).",
    });
    // A MolqlError with an expected code: the bridge treats it as a normal
    // "not applied" (no console.error / Next dev overlay), while the toast above
    // still tells the user what to do.
    throw new MolqlError("Open a structure file to apply this selection.", "NO_VIEWER");
  }
  let directive;
  try {
    directive = await applyMolqlToolResult(payload, { target });
  } catch (err) {
    // A valid expression that matched nothing must not look like a silent
    // success: without this the camera used to jump to the world origin and
    // nothing was highlighted.
    if (err instanceof MolqlError && err.code === "EMPTY") {
      toast.error("That selection matched no atoms", {
        description: path
          ? `Nothing in “${path}” matches it — check the chain/residue ids.`
          : undefined,
      });
    }
    throw err;
  }
  if (!directive) {
    console.warn("[frontend-actions] molql result carried no MolQL expression", payload);
  }
});
