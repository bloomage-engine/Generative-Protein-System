/**
 * The one-line "what is happening" label for an assistant message's activity
 * section (`components/assistant-ui/elements/activity-run.tsx`).
 *
 * Pure (no React) so the label rules are Node-testable: the UI only decides
 * WHERE the line goes, never how a step is named. One shared rule set matters
 * because the header is the only place a reader learns what the agent is doing
 * while everything else is collapsed.
 */

/** The minimum of a message part this module reads. */
export interface ActivityPart {
  type?: string;
  status?: { type?: string };
  toolName?: string;
  args?: unknown;
}

/** `mcp__<server>__<tool>` → `<server> · <tool>`; anything else is unchanged. */
export function toolDisplayName(name: string): string {
  if (!name.startsWith("mcp__")) return name;
  const rest = name.slice("mcp__".length);
  const split = rest.indexOf("__");
  if (split <= 0) return rest;
  return `${rest.slice(0, split)} · ${rest.slice(split + 2)}`;
}

/** Shorten a hint so the header never wraps. */
export function clipHint(value: string, max = 56): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length <= max ? compact : `${compact.slice(0, max - 1)}…`;
}

/**
 * The most useful one-line hint in a tool's arguments: the bash command, the
 * file being read/written, a search query or a URL. `undefined` when the args
 * carry nothing worth showing (the label then names the tool alone).
 */
export function argumentHint(args: unknown): string | undefined {
  let value: unknown = args;
  if (typeof args === "string") {
    try {
      value = JSON.parse(args);
    } catch {
      return clipHint(args);
    }
  }
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const text = (key: string): string | undefined =>
    typeof record[key] === "string" && record[key] !== "" ? (record[key] as string) : undefined;

  const command = text("command");
  if (command !== undefined) return clipHint(command.split("\n")[0] ?? command);
  const path = text("file_path") ?? text("path");
  if (path !== undefined) return clipHint(path.split("/").pop() ?? path);
  const query = text("query");
  if (query !== undefined) return clipHint(query);
  const url = text("url");
  if (url !== undefined) return clipHint(url);
  return undefined;
}

/**
 * The label while the turn is running: the LAST part still running wins,
 * because that is what the agent is blocked on. A running step that reports no
 * part status still gets a neutral label rather than an empty header.
 */
export function runningActionLabel(
  parts: readonly (ActivityPart | undefined)[],
  indices: readonly number[],
): string {
  let label: string | undefined;
  for (const index of indices) {
    const part = parts[index];
    if (part === undefined || part.status?.type !== "running") continue;
    if (part.type === "reasoning") {
      label = "Thinking…";
      continue;
    }
    if (part.type === "tool-call" && typeof part.toolName === "string") {
      const name = toolDisplayName(part.toolName);
      const hint = argumentHint(part.args);
      label = hint === undefined ? `Running ${name}…` : `Running ${name}: ${hint}`;
      continue;
    }
    label = "Working…";
  }
  return label ?? "Working…";
}

/**
 * The resting label of a finished activity block:
 * `Thought for 12s · 5 tools`, `Used 5 tools` (no reasoning) or
 * `Thought for 12s` (no tools).
 */
export function restingActionLabel(input: {
  thought: boolean;
  toolCalls: number;
  streamMs?: number | undefined;
}): string {
  const bits: string[] = [];
  if (input.thought) {
    const ms = input.streamMs;
    bits.push(
      ms !== undefined && ms > 0 ? `Thought for ${Math.max(1, Math.round(ms / 1000))}s` : "Thought",
    );
  }
  if (input.toolCalls > 0) {
    bits.push(`${input.toolCalls} ${input.toolCalls === 1 ? "tool" : "tools"}`);
  }
  return bits.length > 0 ? bits.join(" · ") : "Done";
}

/** The whole header label for one activity block. */
export function activityLabel(input: {
  parts: readonly (ActivityPart | undefined)[];
  indices: readonly number[];
  counts: { running: number; requiresAction: number; incomplete: number };
  streamMs?: number | undefined;
}): string {
  if (input.counts.running > 0) return runningActionLabel(input.parts, input.indices);
  if (input.counts.requiresAction > 0) return "Waiting for your input";
  if (input.counts.incomplete > 0) return "Finished with errors";
  const toolCalls = input.indices.filter((i) => input.parts[i]?.type === "tool-call").length;
  const thought = input.indices.some((i) => input.parts[i]?.type === "reasoning");
  return restingActionLabel({ thought, toolCalls, streamMs: input.streamMs });
}
