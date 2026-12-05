import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const heading = /^#{1,2} \[(\d+\.\d+\.\d+)\]/;

// The newest stable release, from the CHANGELOG.md semantic-release writes at the root
// (prereleases such as 2.2.0-next.2 don't match). undefined where the file isn't there.
export function latestRelease(): string | undefined {
  try {
    const changelog = readFileSync(join(process.cwd(), '..', 'CHANGELOG.md'), 'utf8');
    for (const line of changelog.split('\n')) {
      const match = heading.exec(line);
      if (match) return match[1];
    }
  } catch {
    // a build without the repository around it: the page says it without a version
  }
  return undefined;
}
