// Hides what covers a page without being part of it: an "Unlock more content
// / view a short ad" box, a newsletter or app pop-up, a dimmed backdrop, a
// cookie banner with no way to turn it down. In two ways:
//
// - by itself, on every tab of a run (hide-walls.cjs), for ad walls only: a
//   box on top of the page whose words ask for an ad to be watched or an ad
//   blocker turned off, and the backdrop it leaves behind;
// - when the agent asks (clear_overlays, through live-bridge.cjs), for
//   anything fixed over the page that covers a good part of the screen.
//
// Boxes are hidden, not removed: a site that finds its box gone often puts up
// a new one. It never hides a bot check (a challenge's frame), and leaves
// alone anything else with a field to fill, since the agent may need those.
"use strict";

/**
 * Runs in the page. Returns what it hid, in words, and whether it let the
 * page scroll again. What it hid is kept in the browser's own world for
 * scripts like this one, where the page can't see it, for showInPage.
 */
function hideInPage({ wallsOnly }) {
  const CHECK =
    /challenges\.cloudflare\.com|turnstile|recaptcha|hcaptcha|captcha-delivery|arkoselabs|funcaptcha|perimeterx|px-cdn|px-captcha/i;
  const FIELDS =
    'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), textarea, select';
  const DIALOG = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';
  /** Things a backdrop doesn't have. */
  const CONTENT = `img, svg, video, canvas, iframe, object, embed, button, ${FIELDS}`;
  /** What an ad wall says. */
  const WALL_WORDS = [
    /\b(view|watch|see)\b[^.]{0,20}\b(ads?|adverts?|advertisements?)\b/i,
    /\bunlock (more|the|this|full|free|all) (content|site|page|article|access)\b/i,
    /\b(disable|turn off|pause|allow ads|whitelist|using an?)\b[^.]{0,40}\bad[ -]?block/i,
  ];
  /** A wall is a short box; anything longer is a page that happens to use the words. */
  const WALL_MAX_TEXT = 1500;
  /** Where a wall sits: over the middle of the screen, as shares of its width and height. */
  const MIDDLE = [
    [0.5, 0.5],
    [0.5, 0.3],
    [0.5, 0.7],
    [0.3, 0.5],
    [0.7, 0.5],
  ];
  /** The least share of the screen something covers to be in the way: a dialog box, anything else, a backdrop. */
  const COVERS = { dialog: 0.05, other: 0.2, backdrop: 0.5 };
  /** Holding more than this share of the page's words, and its landmarks, it is the page. */
  const PAGE_SHARE = 0.5;
  const LANDMARKS = 'main, [role="main"], nav, footer';
  const VISIBLE_OPACITY = 0.05;
  const LAID_OVER = ["fixed", "sticky", "absolute"];
  const MAX_WORDS = 80;

  globalThis.brokerBreakHidden ??= [];
  const kept = globalThis.brokerBreakHidden;
  const screen = innerWidth * innerHeight;
  const shown = (el, cs) =>
    cs.display !== "none" &&
    cs.visibility !== "hidden" &&
    Number(cs.opacity) > VISIBLE_OPACITY &&
    el.getClientRects().length > 0;
  const covers = (el) => {
    const r = el.getBoundingClientRect();
    const w = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0));
    const h = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
    return (w * h) / screen;
  };
  // biome-ignore lint/performance/useDomNodeTextContent: only the words that show count, not styles, scripts or what's hidden.
  const text = (el) => (el.innerText ?? el.textContent ?? "").replace(/\s+/g, " ").trim();
  const isCheck = (el) =>
    [...el.querySelectorAll("iframe, script")].some((f) => CHECK.test(f.getAttribute("src") || "")) ||
    CHECK.test(el.id || "") ||
    CHECK.test(typeof el.className === "string" ? el.className : "");
  /** Something the agent may need: a bot check, or a field to fill. */
  const isNeeded = (el) => isCheck(el) || el.querySelector(FIELDS) !== null;
  const isWall = (el) => {
    const t = text(el);
    return t.length <= WALL_MAX_TEXT && WALL_WORDS.some((w) => w.test(t));
  };
  const isPage = (el) =>
    el.querySelector(LANDMARKS) !== null && text(el).length > PAGE_SHARE * text(document.body).length;
  const isDialog = (el) => el.matches(DIALOG) || el.querySelector(DIALOG) !== null;

  const words = (el) => {
    const label = el.getAttribute("aria-label") || text(el);
    const role = el.getAttribute("role") || el.tagName.toLowerCase();
    return label
      ? `${role}: "${label.slice(0, MAX_WORDS)}${label.length > MAX_WORDS ? "…" : ""}"`
      : `${role} (no text; a backdrop)`;
  };
  const hidden = [];
  /** Hidden in this look. A site's transition can keep one drawn a moment longer. */
  const done = new Set();
  const hide = (el) => {
    hidden.push(words(el));
    done.add(el);
    const modal = el.matches("dialog:modal");
    if (!kept.some((k) => k.el === el)) {
      kept.push({
        el,
        modal,
        display: el.style.getPropertyValue("display"),
        priority: el.style.getPropertyPriority("display"),
      });
    }
    // An open modal keeps the page behind it from taking clicks, even when it isn't drawn.
    if (modal) el.close();
    el.style.setProperty("display", "none", "important");
  };

  /** What's on top at a point, looking into web components too. */
  const topAt = (x, y) => {
    let el = document.elementFromPoint(x, y);
    while (el?.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  };
  const parent = (el) => el.assignedSlot ?? el.parentElement ?? el.getRootNode().host ?? null;
  /** Everything laid over the page at the middle of the screen, innermost first. */
  const overMiddle = () => {
    const found = new Set();
    for (const [x, y] of MIDDLE) {
      const top = topAt(x * innerWidth, y * innerHeight);
      for (let el = top; el && el !== document.body && el !== document.documentElement; el = parent(el)) {
        if (LAID_OVER.includes(getComputedStyle(el).position) || el.matches("dialog[open]")) found.add(el);
      }
    }
    return [...found];
  };
  const drawsSomething = (el) => [...el.querySelectorAll(CONTENT)].some((c) => c.getClientRects().length > 0);
  const isBackdrop = (el) => covers(el) >= COVERS.backdrop && !text(el) && !drawsSomething(el);
  /** Hides what's over the middle and fits, until nothing does: what was behind it comes up next. */
  const hideOverMiddle = (fits) => {
    const next = () => overMiddle().find((el) => !done.has(el) && fits(el));
    for (let el = next(); el; el = next()) hide(el);
  };

  hideOverMiddle((el) => covers(el) >= COVERS.dialog && isWall(el) && !isNeeded(el));
  if (hidden.length) hideOverMiddle(isBackdrop);

  if (!wallsOnly) {
    const found = [];
    for (const el of document.querySelectorAll("body *")) {
      if (found.some((f) => f.contains(el))) continue;
      const cs = getComputedStyle(el);
      if (cs.position !== "fixed" && cs.position !== "sticky" && !el.matches("dialog[open]")) continue;
      if (!shown(el, cs) || covers(el) < (isDialog(el) ? COVERS.dialog : COVERS.other)) continue;
      if (isNeeded(el) || isPage(el)) continue;
      found.push(el);
    }
    for (const el of found) hide(el);
  }

  let unlocked = false;
  // By itself, only a page a wall was on: others may keep from scrolling on purpose.
  if (!wallsOnly || kept.length) {
    const set = (el, property, value) => {
      el.style.setProperty(property, value, "important");
      unlocked = true;
    };
    for (const el of [document.documentElement, document.body]) {
      const cs = getComputedStyle(el);
      if (cs.overflowY === "hidden") set(el, "overflow", "auto");
      if (el === document.body && cs.position === "fixed") set(el, "position", "static");
      if (cs.pointerEvents === "none") set(el, "pointer-events", "auto");
    }
    for (const el of document.querySelectorAll("body > [inert]")) {
      el.removeAttribute("inert");
      unlocked = true;
    }
  }
  return { hidden, unlocked };
}

/** Runs in the page. Puts back what hideInPage hid, for a household that lets the agent watch a wall's ad. */
function showInPage() {
  const kept = globalThis.brokerBreakHidden ?? [];
  const back = kept.filter((k) => k.el.isConnected);
  for (const k of back) {
    k.el.style.setProperty("display", k.display, k.priority);
    if (k.modal) k.el.showModal();
  }
  kept.length = 0;
  return { shown: back.length };
}

/** Tabs whose wall was put back so the agent can watch its ad, and the page each was on. */
const watching = new WeakMap();
/** A tab's page. An ad can add a #part to the address while it plays, which isn't another page. */
const pageOf = (page) => page.url().split("#")[0];

/** Clears what covers a Playwright page, when the agent asks. */
async function clearOverlays(page) {
  watching.delete(page);
  return page.evaluate(hideInPage, { wallsOnly: false });
}

/** Hides an ad wall on a Playwright page, if one is up. Null on a page whose ad the agent is watching. */
async function hideWall(page) {
  return watching.get(page) === pageOf(page) ? null : page.evaluate(hideInPage, { wallsOnly: true });
}

/** Puts the page's ad wall back, and leaves it up until the tab goes to another page or is cleared again. */
async function showWall(page) {
  watching.set(page, pageOf(page));
  return page.evaluate(showInPage);
}

module.exports = { clearOverlays, hideWall, showWall };
