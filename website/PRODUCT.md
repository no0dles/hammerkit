# Product: hammerkit.dev

The website and documentation of hammerkit, a containerized build tool. Source:
`website/` (Next.js, Fumadocs, static export to GitHub Pages).

## Who visits

- **A developer or tech lead who has heard of hammerkit** and decides in a minute
  whether it is worth a try. They know Docker and CI. They distrust marketing.
- **A developer who already uses it** and looks up a key, a flag or a rule of the
  build file. They come back many times and arrive from search or a link.
- **Whoever runs coding agents** and wants builds, secrets and compute under control.
  Their agents read the site too (`/llms.txt`, per-page Markdown).

## What they came to do

- **Landing page (`/`): Persuade.** Understand the offer in one line, see proof that
  it is real (the before/after scenes, the build file, the CI file), and take one
  action: install it or open the first tutorial.
- **Docs (`/docs`): Read.** Find the one page that answers the question, read it at a
  comfortable measure, copy a working example, and go on to the next page.
- **Changelog (`/changelog`): Read.** See what changed in a release.

## Constraints

- Static site: `output: 'export'`, no server at run time, hosted on GitHub Pages.
- Fumadocs UI (emerald preset) and Tailwind 4 carry the docs. The landing page is
  custom React on the same tokens.
- Docs are MDX (about 100 pages). YAML examples are checked against the build-file
  schema by `src/schema/doc-build-files.spec.ts`: an example the tool rejects fails
  the unit tests. Docs may not drift from the tool.
- Plain, exact language. State what the tool does, not what it could be. The repo's
  [VALUES.md](../VALUES.md) applies.
- Light and dark theme, phone to wide desktop, keyboard and screen reader use.
- Fonts load from Google at build time. Without network a fallback font shows.
