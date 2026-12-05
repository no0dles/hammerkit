import { readFileSync } from 'node:fs';

const heading = /^#{1,2} \[(\d+\.\d+\.\d+)\]/;

// The newest stable release, from the CHANGELOG.md semantic-release writes at the root
// (prereleases such as 2.2.0-next.2 don't match). undefined where the file isn't there.
// next.config.mjs sets CHANGELOG_PATH from its own location, so the directory next runs
// from doesn't matter (import.meta.url of a bundled module points into .next, not here).
export function latestRelease(): string | undefined {
  const path = process.env.CHANGELOG_PATH;
  if (!path) return undefined;
  try {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const match = heading.exec(line);
      if (match) return match[1];
    }
  } catch {
    // a build without the repository around it: the page says it without a version
  }
  return undefined;
}
