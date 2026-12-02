/**
 * The activity header is the ONLY thing a reader sees while a turn runs (every
 * step is collapsed under it), so its label rules are a user-facing contract:
 * name the action, name the tool, never leave it empty.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  activityLabel,
  argumentHint,
  clipHint,
  restingActionLabel,
  runningActionLabel,
  toolDisplayName,
} from "../lib/activity-label.ts";

test("an MCP tool reads as server · tool, not as its wire name", () => {
  assert.equal(toolDisplayName("mcp__paper-search-mcp__search_papers"), "paper-search-mcp · search_papers");
  assert.equal(toolDisplayName("mcp__paper-download-mcp__download_paper"), "paper-download-mcp · download_paper");
  assert.equal(toolDisplayName("bash"), "bash");
  assert.equal(toolDisplayName("mcp__broken"), "broken");
});

test("the hint picks the most telling argument", () => {
  assert.equal(argumentHint({ command: "curl -s https://x\n| head" }), "curl -s https://x");
  assert.equal(argumentHint({ file_path: "/data/proj/PROJECT.md" }), "PROJECT.md");
  assert.equal(argumentHint({ path: "docs/a/b.md" }), "b.md");
  assert.equal(argumentHint({ query: "salidroside glycosyltransferase" }), "salidroside glycosyltransferase");
  assert.equal(argumentHint({ url: "https://api.deepseek.com" }), "https://api.deepseek.com");
  // dsh carries args as a JSON string; a non-JSON string is its own hint.
  assert.equal(argumentHint('{"command":"ls -la"}'), "ls -la");
  assert.equal(argumentHint("plain text"), "plain text");
  assert.equal(argumentHint({ unrelated: 1 }), undefined);
  assert.equal(argumentHint(undefined), undefined);
});

test("a long hint is clipped, never wrapped", () => {
  const clipped = clipHint("x".repeat(120));
  assert.equal(clipped.length, 56);
  assert.ok(clipped.endsWith("…"));
});

test("the running label names the LAST running step", () => {
  const parts = [
    { type: "reasoning", status: { type: "complete" } },
    { type: "tool-call", toolName: "bash", args: { command: "sleep 5" }, status: { type: "complete" } },
    { type: "reasoning", status: { type: "running" } },
  ];
  assert.equal(runningActionLabel(parts, [0, 1, 2]), "Thinking…");

  const toolAfter = [
    { type: "reasoning", status: { type: "complete" } },
    { type: "tool-call", toolName: "read", args: { file_path: "/p/PROJECT.md" }, status: { type: "running" } },
  ];
  assert.equal(runningActionLabel(toolAfter, [0, 1]), "Running read: PROJECT.md");
});

test("a tool with no useful args still names the tool", () => {
  assert.equal(
    runningActionLabel(
      [{ type: "tool-call", toolName: "todo_write", args: {}, status: { type: "running" } }],
      [0],
    ),
    "Running todo_write…",
  );
  // No part reports running (a gap between steps): still a label, never "".
  assert.equal(runningActionLabel([{ type: "reasoning", status: { type: "complete" } }], [0]), "Working…");
});

test("the resting label is the asked-for summary", () => {
  assert.equal(restingActionLabel({ thought: true, toolCalls: 5, streamMs: 12_000 }), "Thought for 12s · 5 tools");
  assert.equal(restingActionLabel({ thought: true, toolCalls: 1, streamMs: 999 }), "Thought for 1s · 1 tool");
  assert.equal(restingActionLabel({ thought: false, toolCalls: 3 }), "3 tools");
  assert.equal(restingActionLabel({ thought: true, toolCalls: 0 }), "Thought");
});

test("activityLabel ranks running > waiting > errors > resting", () => {
  const parts = [{ type: "reasoning", status: { type: "running" } }];
  assert.equal(
    activityLabel({
      parts,
      indices: [0],
      counts: { running: 1, requiresAction: 1, incomplete: 1 },
    }),
    "Thinking…",
  );
  assert.equal(
    activityLabel({
      parts: [{ type: "tool-call", toolName: "ask_user", status: { type: "requires-action" } }],
      indices: [0],
      counts: { running: 0, requiresAction: 1, incomplete: 0 },
    }),
    "Waiting for your input",
  );
  assert.equal(
    activityLabel({
      parts: [{ type: "tool-call", toolName: "bash", status: { type: "incomplete" } }],
      indices: [0],
      counts: { running: 0, requiresAction: 0, incomplete: 1 },
    }),
    "Finished with errors",
  );
  assert.equal(
    activityLabel({
      parts: [
        { type: "reasoning", status: { type: "complete" } },
        { type: "tool-call", toolName: "bash", status: { type: "complete" } },
      ],
      indices: [0, 1],
      counts: { running: 0, requiresAction: 0, incomplete: 0 },
      streamMs: 12_000,
    }),
    "Thought for 12s · 1 tool",
  );
});
