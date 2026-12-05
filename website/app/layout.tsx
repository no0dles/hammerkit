import { Inter } from 'next/font/google';
import { Provider } from '@/components/provider';
import './global.css';
import type { Metadata } from 'next';

import { siteUrl } from '@/lib/shared';

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: { default: 'hammerkit — containerized builds with incremental caching', template: '%s | hammerkit' },
  description: 'One build definition that runs the same way on your dev machine, in CI and in a coding agent’s sandbox.',
  // the docs pages bring an image of their own (app/og/docs)
  openGraph: { images: '/og/home/image.png' },
};

const inter = Inter({
  subsets: ['latin'],
});

export default function Layout({ children }: LayoutProps<'/'>) {
  return (
    <html lang="en" className={inter.className} suppressHydrationWarning>
      <body className="flex flex-col min-h-screen">
        <Provider>{children}</Provider>
      </body>
    </html>
  );
}
