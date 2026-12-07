"use client";

/**
 * "New question at the TOP of the screen, then ride the bottom."
 *
 * The viewport runs in `turnAnchor="top"` mode, so the framework pins the
 * just-sent question to the top of the scroll box and keeps a reserve spacer
 * below the streaming answer. Its own auto-follow is disabled in that mode
 * (a top anchor is meant for focused reading), but this app wants the classic
 * follow once the answer outgrows the screen — so this component pins the
 * bottom itself, always. That happens to be exactly the anchor position while
 * the reserve still fills the rest of the viewport (the reserve exists to make
 * `scrollTop = max` equal "question at the top"), and it becomes a real follow
 * the moment the answer is taller than the screen.
 *
 * A wheel / touch / paging gesture hands control to the reader for the rest of
 * that turn; scrolling back to the bottom (or sending the next question) gives
 * it back. Renders nothing.
 */

import { useEffect, useRef, type FC } from "react";
import { useAuiEvent, useAuiState, useThreadViewport } from "@assistant-ui/react";

/** A wheel/touch step or a paging key means "the reader is steering now". */
const isPagingKey = (event: KeyboardEvent): boolean =>
  event.key === "PageUp" ||
  event.key === "PageDown" ||
  event.key === "ArrowUp" ||
  event.key === "ArrowDown" ||
  event.key === "Home" ||
  event.key === "End" ||
  (event.key === " " && event.shiftKey);

/** Distance from the bottom that still counts as "at the bottom". */
const BOTTOM_SLACK_PX = 8;

export const TurnFollowScroll: FC = () => {
  const viewport = useThreadViewport((s) => s.element.viewport);
  const isRunning = useAuiState((s) => s.thread.isRunning);
  const runningRef = useRef(isRunning);
  runningRef.current = isRunning;
  const followRef = useRef(true);

  useEffect(() => {
    if (viewport === null) return;
    let frame: number | null = null;

    const pin = (): void => {
      frame = null;
      if (!followRef.current || !runningRef.current) return;
      // The message column (with the top-anchor reserve inside it) is what
      // grows while a turn streams.
      viewport.scrollTop = viewport.scrollHeight;
    };
    const schedule = (): void => {
      if (frame === null) frame = requestAnimationFrame(pin);
    };

    const content =
      viewport.querySelector<HTMLElement>('[data-slot="aui_message-group"]')?.parentElement ??
      viewport;
    const observer = new ResizeObserver(schedule);
    observer.observe(content);

    const handOver = (): void => {
      followRef.current = false;
    };
    const reclaimAtBottom = (): void => {
      const remaining = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
      if (remaining <= BOTTOM_SLACK_PX) followRef.current = true;
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isPagingKey(event)) handOver();
    };

    viewport.addEventListener("wheel", handOver, { passive: true });
    viewport.addEventListener("touchmove", handOver, { passive: true });
    viewport.addEventListener("keydown", onKeyDown);
    viewport.addEventListener("scroll", reclaimAtBottom, { passive: true });
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      viewport.removeEventListener("wheel", handOver);
      viewport.removeEventListener("touchmove", handOver);
      viewport.removeEventListener("keydown", onKeyDown);
      viewport.removeEventListener("scroll", reclaimAtBottom);
    };
  }, [viewport]);

  // A new question re-arms following: the viewport's top anchor places it, and
  // the stream then rides the bottom.
  useAuiEvent("thread.runStart", () => {
    followRef.current = true;
  });

  return null;
};
