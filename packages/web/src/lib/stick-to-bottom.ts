import { useCallback, useLayoutEffect, useRef, useState } from "react";

/** How close to the end (in pixels) still counts as "at the bottom". */
const SLACK = 24;

/** Whether a scrolled box is showing its last line. */
export const atBottom = (b: { scrollHeight: number; scrollTop: number; clientHeight: number }) =>
  b.scrollHeight - b.scrollTop - b.clientHeight < SLACK;

/**
 * Keep a scrolling log showing its newest output. It follows while it rests
 * at the bottom; scrolling up to read stops following, and scrolling back
 * down starts it again. Only the box scrolls, never the page.
 *
 * `content` is anything that changes when output arrives; `enabled` turns
 * following off (for a log that's finished).
 */
export function useStickToBottom<T extends HTMLElement>(content: unknown, enabled = true) {
  const ref = useRef<T>(null);
  const [follow, setFollow] = useState(true);
  const toBottom = useCallback(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, []);
  // Before paint, so new output never flashes in above the fold first.
  // biome-ignore lint/correctness/useExhaustiveDependencies: content is the trigger, not read here.
  useLayoutEffect(() => {
    if (enabled && follow) toBottom();
  }, [enabled, follow, content, toBottom]);
  const onScroll = () => {
    if (enabled && ref.current) setFollow(atBottom(ref.current));
  };
  /** Jump to the newest output and follow it again (e.g. when the log is opened). */
  const resume = () => {
    setFollow(true);
    toBottom();
  };
  return { ref, follow, setFollow, onScroll, resume };
}
