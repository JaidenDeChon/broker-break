# Broker Break brand

How the dashboard looks and why. The tokens live in `packages/web/src/index.css`; `packages/web/test/contrast.test.ts` checks the color pairs below in all six themes. Change a value there, not in a component.

**Personality:** calm, exact, on your side. The product deals with something unsettling (strangers selling your address), so the interface should feel like a quiet control room: confident numbers, soft depth, crisp corners, no alarm-red unless something is actually wrong.

**Lineage:** the palette comes from [jaiden.dev](https://jaiden.dev): its brand blue (`hsl(211 100% 50%)`, `#007bff`) and darker blue (`#0062cc`), its highlighter yellow (`hsl(51 100% 50%)`, `#ffd900`), and its zinc neutrals.

## Name and mark

- **Name:** always "Broker Break", two words, title case. The CLI stays `pd`.
- **Wordmark:** "Broker" in the text color, "**Break**" one weight heavier in `--primary`. Set with tight tracking (`tracking-tight`). Never in a gradient: text stays a solid, contrast-checked color.
- **Mark:** one chain link snapped through the middle, tilted 45°, with small sparks at the break, on a rounded square (radius 7 of 32) filled with the brand gradient (`--brand-from` → `--brand-to`, top left to bottom right; the horizontal version is the `bg-brand` utility) and a faint white inner edge. The glyph is `--brand-ink`: highlighter yellow on blue, like the yellow arcs over jaiden.dev's globe. Component: `BrandMark` / `Wordmark` in `components/brand.tsx`.
- **Clear space:** at least half the mark's width on every side. Minimum size 20px.
- In high-contrast themes the gradient collapses to the solid primary.

## Color

Each theme defines the same set of tokens. The brand hue is **Signal blue** with **Highlighter yellow** as its partner. Blue does the work (actions, links, active state, data bars); yellow is the spark, used sparingly: the logo glyph, the focus ring in dark themes, selected text, and a faint wash behind the page. Yellow is never a text color on a light surface (it can't reach 4.5:1 there). Neutrals are zinc: plain gray with the faintest cool cast.

| Token                | Job                                        | Light                  | Dark      | Rule                                  |
| -------------------- | ------------------------------------------ | ---------------------- | --------- | ------------------------------------- |
| `--primary`          | Main actions, links, active state          | `#0062cc`              | `#4da3ff` | ≥ 4.5:1 on every surface (7:1 in HC)  |
| `--primary-soft`     | Tinted fills behind active nav, icon chips | `#e5f0ff`              | `#0f2440` | text and primary on it ≥ 4.5:1        |
| `--brand-from/to`    | Logo and data-bar gradient only            | `#0070e8` → `#0052ad`  | same      | `--brand-ink` on both ends ≥ 3:1      |
| `--brand-ink`        | The logo glyph                             | `#ffd900`              | `#ffd900` |                                       |
| `--ring`             | Focus outline                              | `#0062cc`              | `#ffd900` | ≥ 3:1 on every surface                |
| `--highlight`        | Selected text (`::selection`)              | `#ffd900` on `#09090b` | same      | sepia uses `#e6bf1a`                  |
| `--background`       | Page                                       | `#f5f6f8`              | `#0f1013` |                                       |
| `--card`             | Raised surfaces                            | `#ffffff`              | `#17181c` | one step lighter than the page        |
| `--muted`            | Wells, table headers, tracks               | `#eef0f3`              | `#212227` |                                       |
| `--lane-*`           | Listing stages and chart series            | see CSS                | see CSS   | ≥ 4.5:1 on background, card and muted |
| `--glow`, `--glow-2` | Two soft radial washes behind the page     | 10% blue / 10% yellow  | 16% / 5%  | transparent in HC                     |

**Per theme:**

- **Light / Dark:** the reference palettes above. Light primary is jaiden.dev's darker blue (`#0062cc`), since the pure `#007bff` is 4:1 on white and fails AA for text. Dark primary is jaiden.dev's dark-mode blue (`#4da3ff`); dark is near-black zinc, close to jaiden.dev's `#09090b`.
- **OLED dark:** true black page, near-black cards (`#0a0a0b`), same blue and yellow as dark. Shadows can't show on black, so depth comes from the lit top edge and a faint outer ring.
- **Sepia light:** the yellow-led variant. Its users chose it for warm, low-blue light, so blue steps aside: primary is a deep ochre (`#6b4f00`) derived from the brand yellow, the logo is a gold gradient (`#c9a100` → `#e6bf1a`) with a dark brown glyph, and shadows are brown-tinted.
- **High-contrast light / dark:** no gradients, glows or soft shadows (`--elev-*` is an empty `0 0 #0000` shadow, so Tailwind rings still compose; `bg-brand` and the logo collapse to the solid primary; chart areas lose their fill); borders are solid black or white and do all the separating. Primary is deep brand blue (`#003d99`, with a yellow glyph in the logo) or the brand yellow itself (`#ffd900`).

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

Every raised surface has a lit top edge (the inset highlight), so things read as lit from above rather than flat boxes. The page sits on two faint brand glows. The sidebar is translucent (`bg-card/70` + blur). Radii are tight, like jaiden.dev's: 4 / 6 / 8 / 12px (`sm` … `xl`). Buttons, inputs and selects use `md` (6px); nav items and small wells `lg`; cards and tables `xl`; chips are fully round. Big pill-ish corners on buttons read as soft and generic, so keep controls at `md`.

## Motion

- **Easing:** `--ease-out` (`cubic-bezier(0.22, 1, 0.36, 1)`). **Durations:** 120–200ms (exits: the overlay fades in 120ms, the drawer slides out in 200ms), 200ms (hover, color), 320ms (entrances). A new control that moves takes 300ms, and its color changes and fades 100ms (the on/off switch).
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
- `Button`: `rounded-md`. `default` is primary with a 12% top sheen and `shadow-sm` (solid in HC); `outline` and `destructive` sit on `bg-card` with `shadow-xs`; `ghost` has no fill.
- `Input` / `Select`: `rounded-md` (matches buttons), `bg-card`, `shadow-xs`; focus shows the ring outline.
- `Badge`: fully round, faint muted fill, colored border and text from the lane.
- `Table`: wrapped in a card; uppercase muted header row; rows tint on hover.
- `Sheet`: card surface, `shadow-lg`, rounded left edge, slide and fade.
- Header: on every page, sticky, with the wordmark on the left and the `Agent` switch on the right. Nothing else goes in it. What the switch means while it's off or something is wrong is said in the page, not in the header.
- Nav: the current page gets `primary-soft`, bold text and a primary bar on its left edge, so it never depends on color alone.
