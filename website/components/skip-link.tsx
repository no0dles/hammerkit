// The first stop of the keyboard: jumps over the navigation to the content of the page.
export function SkipLink({ href }: { href: string }) {
  return (
    <a
      href={href}
      className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-full focus:bg-fd-primary focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-fd-primary-foreground"
    >
      Skip to content
    </a>
  );
}
