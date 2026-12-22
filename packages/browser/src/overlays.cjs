// Clears what covers a page without being part of it: an "Unlock more
// content / view a short ad" box, a newsletter or app pop-up, a dimmed
// backdrop, a cookie banner with no way to turn it down. Run on the agent's
// current tab when it asks (clear_overlays, through live-bridge.cjs), never on
// its own. It removes elements fixed over the page that cover a good part of
// the screen, and lets the page scroll again. It never removes a bot check
// (a challenge's frame) or anything with a field to fill, since the agent may
// need those.
"use strict";

/** Runs in the page. Returns what it removed, in words, and whether it unlocked scrolling. */
function clearInPage() {
  const CHECK =
    /challenges\.cloudflare\.com|turnstile|recaptcha|hcaptcha|captcha-delivery|arkoselabs|funcaptcha|perimeterx|px-cdn|px-captcha/i;
  const screen = innerWidth * innerHeight;
  const shown = (el, cs) =>
    cs.display !== "none" && cs.visibility !== "hidden" && Number(cs.opacity) > 0.05 && el.getClientRects().length > 0;
  const covers = (el) => {
    const r = el.getBoundingClientRect();
    const w = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0));
    const h = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
    return (w * h) / screen;
  };
  const keep = (el) =>
    el.querySelector(
      'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), textarea, select',
    ) ||
    [...el.querySelectorAll("iframe, script")].some((f) => CHECK.test(f.getAttribute("src") || "")) ||
    CHECK.test(el.id || "") ||
    CHECK.test(typeof el.className === "string" ? el.className : "");
  const found = [];
  for (const el of document.querySelectorAll("body *")) {
    if (found.some((f) => f.contains(el))) continue;
    const cs = getComputedStyle(el);
    if (cs.position !== "fixed" && cs.position !== "sticky") continue;
    if (!shown(el, cs)) continue;
    const modal =
      el.matches('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]') ||
      el.querySelector('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]');
    // A backdrop or pop-up covering a fifth of the screen, or a dialog box of any useful size.
    if (covers(el) < (modal ? 0.05 : 0.2)) continue;
    if (keep(el)) continue;
    found.push(el);
  }
  // Open <dialog>s shown as modals sit in the top layer, not in the flow.
  for (const d of document.querySelectorAll("dialog[open]")) {
    if (!found.some((f) => f.contains(d)) && !keep(d)) found.push(d);
  }
  const words = (el) => {
    const label = el.getAttribute("aria-label") || (el.textContent || "").replace(/\s+/g, " ").trim();
    const role = el.getAttribute("role") || el.tagName.toLowerCase();
    return label ? `${role}: "${label.slice(0, 80)}${label.length > 80 ? "…" : ""}"` : `${role} (no text; a backdrop)`;
  };
  const removed = found.map(words);
  for (const el of found) el.remove();
  let unlocked = false;
  for (const el of [document.documentElement, document.body]) {
    if (!el) continue;
    const cs = getComputedStyle(el);
    if (cs.overflow === "hidden" || cs.overflowY === "hidden") {
      el.style.setProperty("overflow", "auto", "important");
      unlocked = true;
    }
    if (el === document.body && cs.position === "fixed") {
      el.style.setProperty("position", "static", "important");
      unlocked = true;
    }
    if (cs.pointerEvents === "none") {
      el.style.setProperty("pointer-events", "auto", "important");
      unlocked = true;
    }
  }
  for (const el of document.querySelectorAll("body > [inert]")) {
    el.removeAttribute("inert");
    unlocked = true;
  }
  return { removed, unlocked };
}

/** Clears the overlays on a Playwright page. */
async function clearOverlays(page) {
  return page.evaluate(clearInPage);
}

module.exports = { clearOverlays, clearInPage };
