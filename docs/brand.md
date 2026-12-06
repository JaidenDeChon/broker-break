# Broker Break brand

How the dashboard looks and why. The tokens live in `packages/web/src/index.css`; `packages/web/test/contrast.test.ts` checks the color pairs below in all six themes. Change a value there, not in a component.

**Personality:** calm, exact, on your side. The product deals with something unsettling (strangers selling your address), so the interface should feel like a quiet control room: confident numbers, soft depth, no alarm-red unless something is actually wrong.

## Name and mark

- **Name:** always "Broker Break", two words, title case. The CLI stays `pd`.
- **Wordmark:** "Broker" in the text color, "**Break**" one weight heavier in `--primary`. Set with tight tracking (`tracking-tight`). Never in a gradient: text stays a solid, contrast-checked color.
- **Mark:** one chain link snapped through the middle, tilted 45°, with small sparks at the break, on a rounded square (radius 9 of 32) filled with the brand gradient (`--brand-from` → `--brand-to`, top left to bottom right; the horizontal version is the `bg-brand` utility) and a faint white inner edge. The glyph is `--brand-ink`. Component: `BrandMark` / `Wordmark` in `components/brand.tsx`.
- **Clear space:** at least half the mark's width on every side. Minimum size 20px.
- In high-contrast themes the gradient collapses to the solid primary.

## Color

Each theme defines the same set of tokens. The brand hue is **Signal indigo** with a **glacier** (cyan/teal) partner used only in the logo gradient and data bars.

| Token                | Job                                        | Light                   | Dark                  | Rule                                  |
| -------------------- | ------------------------------------------ | ----------------------- | --------------------- | ------------------------------------- |
| `--primary`          | Main actions, links, active state          | `#4f46e5`               | `#a5b4fc`             | ≥ 4.5:1 on every surface (7:1 in HC)  |
| `--primary-soft`     | Tinted fills behind active nav, icon chips | `#ebeafd`               | `#2a2d4a`             | text and primary on it ≥ 4.5:1        |
| `--brand-from/to`    | Logo and data-bar gradient only            | indigo → `#0891b2`      | `#818cf8` → `#22d3ee` | `--brand-ink` on both ends ≥ 3:1      |
| `--background`       | Page                                       | `#f6f7fb`               | `#15161a`             |                                       |
| `--card`             | Raised surfaces                            | `#ffffff`               | `#1d1f25`             | one step lighter than the page        |
| `--muted`            | Wells, table headers, tracks               | `#eef0f6`               | `#272a32`             |                                       |
| `--lane-*`           | Listing stages and chart series            | see CSS                 | see CSS               | ≥ 4.5:1 on background, card and muted |
| `--glow`, `--glow-2` | Two soft radial washes behind the page     | 10% indigo / 8% glacier | 14% / 7%              | transparent in HC                     |

**Per theme:**

- **Light / Dark:** the reference palettes above. Dark is charcoal with a hint of blue, not pure gray.
- **OLED dark:** true black page, near-black cards (`#0b0b0f`). Shadows can't show on black, so depth comes from the lit top edge and a faint outer ring.
- **Sepia light:** a deliberate exception to indigo. Its users chose it for warm, low-blue light, so primary and the brand gradient are burnt umber (`#7a4a12` → `#b4691f`) and shadows are brown-tinted.
- **High-contrast light / dark:** no gradients, glows or soft shadows (`--elev-*` is an empty `0 0 #0000` shadow, so Tailwind rings still compose; `bg-brand` and the logo collapse to the solid primary; chart areas lose their fill); borders are solid black or white and do all the separating. Primary is pure blue (`#0000b0`) or yellow (`#ffd400`).

Status colors (the lanes) are reserved for listing state. Each appears beside a text label or count, never alone.

## Type

- **Family:** Inter Variable when it's installed, then the system UI font (`--font-sans`). Inter's alternates (`cv02 cv03 cv04 cv11`) are turned on for straighter digits. Bundling Inter is a possible follow-up; it would add a font dependency.
- **Scale:** page title 30px semibold; section heading 18px semibold; card title 16px semibold; body 14–16px; eyebrow labels 12px medium, uppercase, wide tracking, in `--muted-foreground`.
- **Headings** use tight tracking. **Numbers** always use tabular figures (`tabular-nums`); KPI values are 30px semibold.

## Depth

Four elevation steps, each a token per theme (`--elev-1..4`, used as `shadow-xs/sm/md/lg`):

| Step          | Use                                           | Light recipe                                    |
| ------------- | --------------------------------------------- | ----------------------------------------------- |
| 1 `shadow-xs` | Controls: inputs, outline buttons, chips      | inset 1px white highlight + 1px hairline shadow |
| 2 `shadow-sm` | Cards, tables, tiles                          | highlight + 4/12px soft shadow                  |
| 3 `shadow-md` | Hover lift, tooltips, primary button on hover | highlight + 16/32px soft shadow                 |
| 4 `shadow-lg` | Drawer and dialogs                            | 24/64px ambient shadow                          |

Every raised surface has a lit top edge (the inset highlight), so things read as lit from above rather than flat boxes. The page sits on two faint brand glows. The sidebar is translucent (`bg-card/70` + blur). Radii: 6 / 8 / 12 / 16px (`sm` … `xl`); cards and tables use `xl`, controls `lg`, chips are fully round.

## Motion

- **Easing:** `--ease-out` (`cubic-bezier(0.22, 1, 0.36, 1)`). **Durations:** 120–200ms (exits: the overlay fades in 120ms, the drawer slides out in 200ms), 200ms (hover, color), 320ms (entrances).
- **Patterns:** pages rise in 6px while fading in; the drawer slides in from the right over a blurred backdrop; interactive cards lift 2px on hover; buttons press down 1px.
- **Reduced motion:** with `prefers-reduced-motion: reduce`, every animation and transition is cut to nothing. The "last check" pulse is hidden.
- Charts don't animate: numbers should be readable the moment they appear.

## Charts

- **Series colors** come from the lane tokens in a fixed order (found, removed, reappeared, submitted, needs, failed), so they follow the theme and its contrast checks. A person keeps their color when the list is filtered.
- **Never color alone:** multi-person lines also use dash patterns; segmented bars have a legend with labels and counts; every chart has a plain-language caption.
- **Lines:** 2px, stepped (counts change in steps), with a soft vertical gradient fill from 28% to 0% (none in high contrast).
- **Bars:** 4px rounded tops anchored to the baseline, 2px gap between bars in a group.
- **Axes and grid:** recessive. Dashed horizontal grid in `--border`, no vertical grid, no tick marks, 12px labels in `--muted-foreground`.
- **Tooltips:** a raised card (`shadow-md`) with the date, a color dot, the series name and the value in tabular figures.
- **Small widgets** (sparklines, rings, segmented bars, top-site bars) are plain SVG/HTML so they render before Recharts loads.

## Components

The shadcn layer in `packages/web/src/components/ui/` carries all of this; pages shouldn't restate it.

- `Card`: `rounded-xl border bg-card shadow-sm`, 20px padding.
- `Button`: `default` is primary with a 12% top sheen and `shadow-sm` (solid in HC); `outline` and `destructive` sit on `bg-card` with `shadow-xs`; `ghost` has no fill.
- `Input` / `Select`: `rounded-lg`, `bg-card`, `shadow-xs`; focus shows the ring outline.
- `Badge`: fully round, faint muted fill, colored border and text from the lane.
- `Table`: wrapped in a card; uppercase muted header row; rows tint on hover.
- `Sheet`: card surface, `shadow-lg`, rounded left edge, slide and fade.
- Nav: the current page gets `primary-soft`, bold text and a primary bar on its left edge, so it never depends on color alone.
