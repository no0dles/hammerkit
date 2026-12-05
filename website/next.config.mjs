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
  images: { unoptimized: true },
};

export default withMDX(config);
