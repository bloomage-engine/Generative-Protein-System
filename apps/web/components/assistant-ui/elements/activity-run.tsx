"use client";

/**
 * The per-message ACTIVITY section: ONE disclosure at the top of an assistant
 * reply that says what the agent is doing RIGHT NOW ("Thinking…", "Running
 * bash: curl …", "paper-search-mcp · search_papers"), and holds every step
 * inside it, collapsed.
 *
 * Why this exists: the framework groups reasoning/tool parts into adjacent
 * runs, and each run used to render its OWN trigger ("Thinking", "3 tool
 * calls", "Thinking", …). A 20-step turn therefore stacked a dozen rows that
 * said nothing about the current action. Now the whole message's activity is a
 * single header; expanding it lists one titled row per step (`Thinking`,
 * `Used tool: bash`, …) and each of those expands to its own body — the same
 * information, one level down instead of one level up.
 *
 * Scope is deliberately ONE MESSAGE (never a thread-wide sticky bar): a resting
 * reply keeps its own "Thought for 12s · 5 tools" line. The label rules live in
 * `lib/activity-label.ts` (pure, Node-tested).
 */

import { useState, type FC, type ReactNode } from "react";
import { ChevronDownIcon, LoaderIcon } from "lucide-react";
import {
  PartByIndexProvider,
  useAuiState,
  useMessageTiming,
} from "@assistant-ui/react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { activityLabel } from "@/lib/activity-label";
import { MarkdownText } from "./markdown-text";
import { collapsePanel, scrollRegion, ShimmerLabel } from "./surfaces";

/** The activity tallies the framework computes for one coalesced group. */
export interface ActivityCounts {
  running: number;
  complete: number;
  incomplete: number;
  requiresAction: number;
}

export interface ActivityRunProps {
  indices: readonly number[];
  counts: ActivityCounts;
  children: ReactNode;
}

export const ActivityRun: FC<ActivityRunProps> = ({ indices, counts, children }) => {
  const parts = useAuiState((s) => s.message.parts);
  const timing = useMessageTiming();
  const [open, setOpen] = useState(false);

  const running = counts.running > 0;
  const failed = counts.incomplete > 0;
  const label = activityLabel({ parts, indices, counts, streamMs: timing?.totalStreamTime });

  return (
    <Collapsible
      data-slot="activity-run"
      open={open}
      onOpenChange={setOpen}
      className="w-full"
    >
      <CollapsibleTrigger className="group/activity text-foreground/55 hover:text-foreground/90 flex max-w-full items-center gap-2 py-1.5 text-[13px] transition-[color,scale] outline-none active:scale-[0.98]">
        {running ? (
          <LoaderIcon className="text-foreground/40 size-3.5 shrink-0 animate-spin" />
        ) : (
          <span
            aria-hidden
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              failed ? "bg-amber-500/70" : "bg-foreground/25",
            )}
          />
        )}
        {running ? (
          <ShimmerLabel active className="relative inline-block max-w-full truncate leading-none">
            {label}
          </ShimmerLabel>
        ) : (
          <span className="truncate leading-none">{label}</span>
        )}
        <ChevronDownIcon className="size-3.5 shrink-0 opacity-60 transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] group-data-open/activity:rotate-180 group-data-panel-open/activity:rotate-180 motion-reduce:transition-none" />
      </CollapsibleTrigger>
      <CollapsibleContent className={cn(collapsePanel, "outline-none")}>
        <div className={cn(scrollRegion, "flex flex-col gap-1 pt-1.5 pb-1")}>{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
};

/**
 * One reasoning part as a titled row: the title (its summary, else "Thinking")
 * is the disclosure; the body is that part's reasoning markdown, rendered by
 * index. Reasoning parts carry no tool UI, so reading the part list directly is
 * safe here (tool rows keep going through the framework's own leaf renderer).
 */
export const ActivityReasoningSteps: FC<{ indices: readonly number[] }> = ({ indices }) => {
  const parts = useAuiState((s) => s.message.parts);
  const rows = indices.flatMap((index) => {
    const part = parts[index];
    if (part === undefined || part.type !== "reasoning") return [];
    return [
      <ReasoningStepRow
        key={index}
        index={index}
        title={part.unstable_summary ?? "Thinking"}
        running={part.status?.type === "running"}
      />,
    ];
  });
  if (rows.length === 0) return null;
  return <div className="flex flex-col">{rows}</div>;
};

const ReasoningStepRow: FC<{
  index: number;
  title: string;
  running: boolean;
}> = ({ index, title, running }) => {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} data-slot="activity-step">
      <CollapsibleTrigger className="group/step text-foreground/60 hover:text-foreground/90 flex w-full items-center gap-2 py-1 text-left text-[13px]">
        <ChevronDownIcon className="size-3 shrink-0 opacity-50 transition-transform duration-200 group-data-open/step:rotate-90 motion-reduce:transition-none" />
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {running ? (
          <LoaderIcon className="text-foreground/40 size-3 shrink-0 animate-spin" />
        ) : null}
      </CollapsibleTrigger>
      <CollapsibleContent className={cn(collapsePanel, "outline-none")}>
        <div
          className={cn(
            scrollRegion,
            "text-foreground/55 border-foreground/10 ml-5 border-l py-1 pl-3 text-xs leading-relaxed",
          )}
        >
          <PartByIndexProvider index={index}>
            <MarkdownText />
          </PartByIndexProvider>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
};
