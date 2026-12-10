/**
 * The live pane's geometry. The pane keeps one shape whatever the agent's
 * browser sends, so a frame never changes its height and never moves the
 * dashboard around it; the picture sits inside, letterboxed when its shape differs.
 * (The bridge drops the frames of full-page screenshots, which are the tall ones.)
 */

/** The pane's shape: the bridge's frame, 1280 by 720. */
export const PANE_RATIO = 1280 / 720;

type Box = { left: number; top: number; width: number; height: number };

/**
 * Where a pointer is on the agent's page, as fractions of it from 0 to 1, for a
 * picture of shape `ratio` contained in `box`. Null in the letterbox bars.
 */
export function pointOnScreen(box: Box, ratio: number, clientX: number, clientY: number) {
  const fitsWidth = ratio >= box.width / box.height;
  const w = fitsWidth ? box.width : box.height * ratio;
  const h = fitsWidth ? box.width / ratio : box.height;
  const x = (clientX - box.left - (box.width - w) / 2) / w;
  const y = (clientY - box.top - (box.height - h) / 2) / h;
  return x < 0 || x > 1 || y < 0 || y > 1 ? null : { x, y };
}

/**
 * A wheel turn in lines (Firefox, some mice) or pages, as pixels of the agent's
 * page, within the ±5000 the server takes (LiveInputBody in server/src/app.ts).
 */
export function wheelPixels(e: { deltaY: number; deltaMode: number }, pageHeight: number) {
  const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? pageHeight : 1;
  return Math.max(-5000, Math.min(5000, Math.round(e.deltaY * unit)));
}
