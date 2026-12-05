import { HomeLayout } from 'fumadocs-ui/layouts/home';
import { SkipLink } from '@/components/skip-link';
import { baseOptions } from '@/lib/layout.shared';

export default function Layout({ children }: LayoutProps<'/'>) {
  return (
    <>
      <SkipLink href="#content" />
      <HomeLayout {...baseOptions()}>{children}</HomeLayout>
    </>
  );
}
