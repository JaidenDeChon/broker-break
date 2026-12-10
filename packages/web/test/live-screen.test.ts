import { describe, expect, test } from "bun:test";
import { isPageCapture, pointOnScreen, wheelPixels } from "../src/lib/live-screen";

describe("live pane geometry", () => {
  const box = { left: 100, top: 50, width: 640, height: 360 };

  test("a picture the pane's shape fills it", () => {
    expect(pointOnScreen(box, 16 / 9, 420, 230)).toEqual({ x: 0.5, y: 0.5 });
    expect(pointOnScreen(box, 16 / 9, 100, 50)).toEqual({ x: 0, y: 0 });
  });

  test("a narrower picture is centred, and its side bars are not the page", () => {
    // 4:3 in 640x360 is 480 wide, with 80px bars each side.
    expect(pointOnScreen(box, 4 / 3, 180, 50)).toEqual({ x: 0, y: 0 });
    expect(pointOnScreen(box, 4 / 3, 660, 410)).toEqual({ x: 1, y: 1 });
    expect(pointOnScreen(box, 4 / 3, 150, 200)).toBeNull();
  });

  test("a wider picture is centred, with bars above and below", () => {
    // 32:9 in 640x360 is 180 tall, with 90px bars.
    expect(pointOnScreen(box, 32 / 9, 420, 140)).toEqual({ x: 0.5, y: 0 });
    expect(pointOnScreen(box, 32 / 9, 420, 100)).toBeNull();
  });

  test("full-page screenshot frames are skipped, ordinary screens are not", () => {
    expect(isPageCapture({ width: 1280, height: 18_816 })).toBe(true);
    expect(isPageCapture({ width: 1280, height: 720 })).toBe(false);
    expect(isPageCapture({ width: 1440, height: 900 })).toBe(false);
    expect(isPageCapture({})).toBe(false);
  });

  test("wheel turns become pixels the server accepts", () => {
    expect(wheelPixels({ deltaY: 120.4, deltaMode: 0 }, 360)).toBe(120);
    expect(wheelPixels({ deltaY: 3, deltaMode: 1 }, 360)).toBe(120);
    expect(wheelPixels({ deltaY: -1, deltaMode: 2 }, 360)).toBe(-360);
    expect(wheelPixels({ deltaY: 99_999, deltaMode: 0 }, 360)).toBe(5000);
  });
});
