import { fileURLToPath } from 'node:url';
import { createMDX } from 'fumadocs-mdx/next';

// The generated files go next to this file, whatever directory next runs from: the
// modules in .source import fumadocs-core, which they find in website/node_modules.
const withMDX = createMDX({ outDir: fileURLToPath(new URL('.source', import.meta.url)) });

/** @type {import('next').NextConfig} */
const config = {
  output: 'export',
  reactStrictMode: true,
  // dev only: the preview of a hammerkit server serves the dev server from its own host
  allowedDevOrigins: ['*.run.home.bertschi.io'],
  // The docs embed files of the repository (<include>../catalog/…</include>). Turbopack
  // reads only below its root, which it takes from the nearest lockfile: the one of the
  // repository, or website/'s own where the root lockfile isn't there (a preview).
  turbopack: { root: fileURLToPath(new URL('..', import.meta.url)) },
  env: { CHANGELOG_PATH: fileURLToPath(new URL('../CHANGELOG.md', import.meta.url)) },
  images: { unoptimized: true },
};

export default withMDX(config);
