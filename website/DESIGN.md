# Design: hammerkit.dev, as it is today

A record of the current visual system, read from `website/app`, `website/components`
and `website/lib`. It describes, it does not judge. Findings of the audit are in the
TRI-275 report.

## Foundation

- **Framework:** Fumadocs UI (`fumadocs-ui/css/emerald.css` and `preset.css`) on
  Tailwind 4. Colors come from its `fd-*` tokens (`fd-background`, `fd-foreground`,
  `fd-muted-foreground`, `fd-card`, `fd-border`, `fd-primary`). Theme is `light` or
  `dark`, switched by a class on `<html>`, default `system`.
- **Type:** Inter (`next/font/google`, latin) for everything. Monospace
  (Tailwind default `font-mono`) for code and the illustrations.
- **Own CSS:** `app/global.css` only adds a stable scrollbar gutter.

## Landing page (`app/(home)/page.tsx`)

- **Hero:** centered, `max-w-3xl`. A pill link ("New in 2.0 …", `text-xs`), an `h1`
  at `text-5xl`/`sm:text-6xl` extra-bold with the second line in an
  emerald-500 to teal-400 gradient, a lead paragraph, a pill button "Get started"
  (`bg-fd-primary`) and a pill with the install command. A blurred emerald blob
  (`bg-emerald-500/25 blur-3xl`) sits behind it.
- **Feature sections:** nine, from `components/home/features.ts`. Each is the same
  two-column block (`max-w-6xl`, `py-20`, `border-t`): a `size-8` icon, an `h2`
  (`text-3xl`), a lead, a row of links with an arrow, and a dark illustration
  (`before-after.tsx`) on the other side. Sides alternate. "experimental" is an outlined pill.
- **Illustration:** `bg-zinc-950`, `rounded-2xl`, `font-mono`, `text-[11px]` with
  `text-[9px]` and `text-[10px]` labels in `white/35` to `white/70`. Emerald, amber and
  red mark pass, warn and fail. It plays once when scrolled into view and stops on its
  last frame; `prefers-reduced-motion` skips it. A `sr-only` paragraph carries the meaning.
- **Stacks:** six tiles (`grid-cols-2` to `lg:grid-cols-6`), a colored letter badge each
  (hard-coded hex per language), `rounded-xl`, lift on hover.
- **CI showcase:** a pill switch (GitHub Actions or GitLab CI) and two code blocks
  (`DynamicCodeBlock`).
- **No footer.** The page ends with the CI showcase.

## Docs (`app/docs`)

Fumadocs defaults: `DocsLayout` with the sidebar tree (about 100 pages, 9 groups from
`content/docs/meta.json`), `DocsPage` with title, description, table of contents,
"copy Markdown" and "view options" buttons, MDX body with Cards, Callouts, Tabs and
Steps. No custom styling.

## Navigation

Top bar (`h-14`, blurred, sticky): logo, Docs, Changelog, search (⌘K), theme toggle,
GitHub. Below `lg` the search, theme and GitHub move away and a menu button shows. Below
`sm` the two links hide.

## Shape and spacing

Pills (`rounded-full`) for actions and badges, `rounded-xl` for cards, `rounded-2xl`
for illustrations. Section rhythm `py-20`, 1px `fd-border` rules between sections.
Widths `max-w-3xl` (hero) and `max-w-6xl` (sections).
