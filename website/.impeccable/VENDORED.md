# Impeccable, vendored for the TRI-275 audit

- Source: https://github.com/pbakaus/impeccable
- Pinned commit: `fd00b34ef636a3b69b82e500b18370664dc9274e` (main, 2026-12-05)
- License: Apache-2.0, Copyright 2025 Paul Bakaus. The license text is in [LICENSE](./LICENSE),
  copied from that commit.
- The upstream `NOTICE.md` lists third-party work only in files that are not copied here
  (the iOS and Android references, the browser extension), so none of it applies.

Copied from that commit, nothing is fetched at run time. Each file has one line added at
the top that points to [LICENSE](./LICENSE); the rest is verbatim:

- `mode-persuade.md` (`skill/reference/mode-persuade.md`): the rules for the landing page.
- `mode-read.md` (`skill/reference/mode-read.md`): the rules for the docs.

Read at that commit and applied, but not copied: `skill/reference/audit.md` (the five
scored dimensions: accessibility, performance, theming, responsive, anti-patterns).
The other commands the audit named (`critique`, `critique-rubric`, `clarify`, `harden`,
`polish`, `document`) are at the same commit under `skill/reference/`; they were not
read for this report.

The detector is not vendored. It is a native binary (`cli/bin/cli.js` downloads it from
a GitHub release) and it needs a browser it can drive. Neither is available in the
sandbox, so its rules were not run.
