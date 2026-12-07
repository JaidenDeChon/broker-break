/** The six themes. The id is the html element's data-theme. */
export const THEMES = [
  { id: "light", name: "Light", note: "White background, standard contrast" },
  { id: "sepia", name: "Sepia light", note: "Warm paper tone, less blue light" },
  { id: "hc-light", name: "High-contrast light", note: "White and black, strong borders" },
  { id: "dark", name: "Dark", note: "Near-black zinc" },
  { id: "oled-dark", name: "OLED dark", note: "True black, for OLED screens" },
  { id: "hc-dark", name: "High-contrast dark", note: "Black and white, strong borders" },
] as const;

export type ThemeId = (typeof THEMES)[number]["id"];
const KEY = "bb-theme";

/** The saved theme, or on first run the one that fits the system's light, dark and contrast settings. */
export function currentTheme(): ThemeId {
  const saved = localStorage.getItem(KEY);
  if (THEMES.some((t) => t.id === saved)) return saved as ThemeId;
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  const more = matchMedia("(prefers-contrast: more)").matches;
  return more ? (dark ? "hc-dark" : "hc-light") : dark ? "dark" : "light";
}

export function applyTheme(id: ThemeId, save = false) {
  document.documentElement.dataset.theme = id;
  if (save) localStorage.setItem(KEY, id);
}
