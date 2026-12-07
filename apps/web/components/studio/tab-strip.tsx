"use client";

import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isCronTaskPath } from "@gps/transport-client";
import { cronIcon, fileIcon, hpcJobIcon, subagentIcon } from "./file-icons";
import { isHpcJobTab, isSubagentTab, kindFor } from "./file-utils";
import { useStudioStore } from "@/store/studio-store";
import { cn } from "@/lib/utils";

/** The open-files tab strip (center of the top bar). */
export function TabStrip() {
  const tabs = useStudioStore((s) => s.tabs);
  const activeTabPath = useStudioStore((s) => s.activeTabPath);
  const setActiveTab = useStudioStore((s) => s.setActiveTab);
  const closeTab = useStudioStore((s) => s.closeTab);

  if (tabs.length === 0) {
    return (
      <div className="flex h-8 items-center px-2 text-xs text-muted-foreground">
        Open a file from the tree to show tabs
      </div>
    );
  }

  return (
    // NEVER scrolls: `overflow-x-auto` produced a draggable scrollbar inside
    // this 32 px row, and it covered the bottom of the filenames. Tabs now
    // SHARE the width (flex-1 basis-0) like browser tabs, so every open file
    // stays visible and its name truncates instead.
    <div role="tablist" className="flex h-8 min-w-0 items-stretch overflow-hidden">
      {tabs.map((tab) => {
        const active = tab.path === activeTabPath;
        return (
          <div
            key={tab.id}
            role="tab"
            aria-selected={active}
            onClick={() => setActiveTab(tab.path)}
            // Middle-click closes the tab, like a browser tab. `preventDefault`
            // on the middle press suppresses the autoscroll cursor.
            onMouseDown={(e) => {
              if (e.button === 1) e.preventDefault();
            }}
            onAuxClick={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                closeTab(tab.path);
              }
            }}
            className={cn(
              // `@container` lets the close button step aside on a narrow tab
              // (container query below); `max-w` keeps a single tab from
              // stretching across the whole bar.
              "@container group relative flex h-8 min-w-0 max-w-[14rem] flex-1 basis-0 cursor-pointer items-center gap-1.5 overflow-hidden border-r border-border/60 px-2 text-xs transition-colors",
              active
                ? "bg-accent text-accent-foreground"
                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            <span className="flex shrink-0 items-center">
              {isCronTaskPath(tab.path) ? cronIcon() : isSubagentTab(tab.path) ? subagentIcon() : isHpcJobTab(tab.path) ? hpcJobIcon() : fileIcon(kindFor(tab.name))}
            </span>
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="min-w-0 flex-1 truncate">{tab.name}</span>
              </TooltipTrigger>
              <TooltipContent side="bottom">{tab.path}</TooltipContent>
            </Tooltip>
            <Button
              variant="ghost"
              size="icon-xs"
              className={cn(
                "h-6 w-6 shrink-0",
                // An inactive tab narrower than ~5.5rem gives the room to its
                // name; the close button returns as the tab widens, and
                // middle-click closes at any width.
                !active && "@max-[5.5rem]:hidden",
              )}
              onClick={(e) => {
                e.stopPropagation();
                closeTab(tab.path);
              }}
              aria-label="Close tab"
            >
              <X className="h-3 w-3" />
            </Button>
          </div>
        );
      })}
    </div>
  );
}
