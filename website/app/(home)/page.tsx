import Link from 'next/link';
import { BeforeAfter } from '@/components/home/before-after';
import { features } from '@/components/home/features';
import { Stacks } from '@/components/home/stacks';
import { installCommand } from '@/components/home/snippets';
import { CiShowcase } from '@/components/home/ci-showcase';
import { CopyCommand } from '@/components/home/copy-command';
import { Footer } from '@/components/home/footer';
import { latestRelease } from '@/lib/release';

// the points from this one on need a hammerkit server, and are experimental
const firstServerFeature = features.findIndex(({ key }) => key === 'remote');

export default function HomePage() {
  const release = latestRelease();

  return (
    // the home layout of Fumadocs is the <main> landmark, a second one is invalid
    <div id="content" tabIndex={-1} className="flex flex-1 flex-col outline-none">
      <section>
        <div className="mx-auto flex max-w-3xl flex-col items-center px-6 pb-20 pt-24 text-center">
          <Link
            href="/docs/remote-compute/sandboxes"
            className="mb-4 inline-flex rounded-full border border-fd-border bg-fd-card px-3 py-1 text-xs font-medium text-fd-muted-foreground hover:text-fd-foreground"
          >
            {release ? `hammerkit ${release}: sandboxes` : 'Sandboxes'} for coding agents on your server →
          </Link>
          <h1 className="text-5xl font-extrabold tracking-tight sm:text-6xl">
            Wait less.
            <br />
            <span className="text-fd-primary">Build more.</span>
          </h1>
          <p className="mt-6 max-w-xl text-lg text-fd-muted-foreground">
            Agentic development needs new tools to scale. hammerkit keeps your secrets safe and your agents in check,
            and spends compute only on work that hasn’t been done yet.
          </p>
          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <Link
              href="/docs/installation"
              className="rounded-full bg-fd-primary px-6 py-3 font-semibold text-fd-primary-foreground shadow hover:opacity-90"
            >
              Get started
            </Link>
            <CopyCommand command={installCommand} />
          </div>
        </div>
      </section>

      {features.map(({ key, icon: Icon, title, text, links, experimental }, i) => (
        <section key={key} className={`border-t border-fd-border ${i >= firstServerFeature ? 'bg-fd-card/50' : ''}`}>
          {i === firstServerFeature && (
            <div className="mx-auto max-w-6xl px-6 pt-20">
              <p className="text-sm font-semibold uppercase tracking-wide text-fd-primary">On a hammerkit server</p>
              <p className="mt-2 max-w-2xl text-lg text-fd-muted-foreground">
                When one machine is the limit, the same build file runs on a server. These parts are experimental.
              </p>
            </div>
          )}
          <div className="mx-auto grid max-w-6xl items-center gap-10 px-6 py-20 lg:grid-cols-2 lg:gap-16">
            <div className={i % 2 === 1 ? 'lg:order-2' : undefined}>
              <Icon className="mb-4 size-8 text-fd-primary" aria-hidden />
              <h2 className="text-3xl font-bold tracking-tight">
                {title}
                {experimental && (
                  <span className="ml-3 inline-block -translate-y-1 rounded-full border border-fd-border px-2 py-0.5 align-middle text-xs font-medium tracking-normal text-fd-muted-foreground">
                    experimental
                  </span>
                )}
              </h2>
              <p className="mt-4 max-w-lg text-lg text-fd-muted-foreground">{text}</p>
              <ul className="mt-6 flex flex-wrap gap-x-6 gap-y-2">
                {links.map(({ label, href }) => (
                  <li key={href}>
                    <Link href={href} className="font-medium text-fd-primary hover:underline">
                      {label} →
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
            <BeforeAfter scene={key} />
          </div>
        </section>
      ))}

      <div className="border-t border-fd-border">
        <Stacks />
      </div>

      <CiShowcase />

      <section className="border-t border-fd-border">
        <div className="mx-auto flex max-w-3xl flex-col items-center px-6 py-20 text-center">
          <h2 className="text-3xl font-bold tracking-tight">Try it on your project</h2>
          <p className="mt-4 max-w-xl text-lg text-fd-muted-foreground">
            Install it, write a build file for one task and run it twice: the second run comes from the cache.
          </p>
          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <Link
              href="/docs/getting-started"
              className="rounded-full bg-fd-primary px-6 py-3 font-semibold text-fd-primary-foreground shadow hover:opacity-90"
            >
              Run your first task
            </Link>
            <CopyCommand command={installCommand} />
          </div>
        </div>
      </section>

      <Footer />
    </div>
  );
}
