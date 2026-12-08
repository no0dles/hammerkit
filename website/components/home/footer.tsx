import Link from 'next/link';
import { gitConfig } from '@/lib/shared';

const repo = `https://github.com/${gitConfig.user}/${gitConfig.repo}`;

const links = [
  { label: 'Documentation', href: '/docs' },
  { label: 'Changelog', href: '/changelog' },
  { label: 'GitHub', href: repo },
  { label: 'npm', href: 'https://www.npmjs.com/package/hammerkit' },
  { label: 'llms.txt', href: '/llms.txt' },
];

export function Footer() {
  return (
    <footer className="border-t border-fd-border">
      <div className="mx-auto flex max-w-6xl flex-col gap-4 px-6 py-10 text-sm text-fd-muted-foreground sm:flex-row sm:items-center sm:justify-between">
        <p>hammerkit: one build definition for your dev machine, CI and coding agents.</p>
        <nav aria-label="Footer">
          <ul className="flex flex-wrap gap-x-6 gap-y-2">
            {links.map(({ label, href }) => (
              <li key={href}>
                {href.startsWith('http') ? (
                  <a href={href} className="hover:text-fd-foreground hover:underline" rel="noreferrer noopener">
                    {label}
                  </a>
                ) : (
                  <Link href={href} className="hover:text-fd-foreground hover:underline">
                    {label}
                  </Link>
                )}
              </li>
            ))}
          </ul>
        </nav>
      </div>
    </footer>
  );
}
