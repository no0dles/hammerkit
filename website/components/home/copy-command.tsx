'use client';
import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';

// A command to copy: the text stays selectable, the button copies it and says so.
export function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
    } catch {
      // no clipboard (an insecure page, a denied permission): the text is there to select
    }
  }

  return (
    <div className="inline-flex items-center gap-1 rounded-full border border-fd-border bg-fd-card py-1 pl-4 pr-1">
      <code className="font-mono text-sm">{command}</code>
      <button
        type="button"
        onClick={copy}
        aria-label={`Copy: ${command}`}
        className="inline-flex size-9 items-center justify-center rounded-full text-fd-muted-foreground transition-colors hover:bg-fd-accent hover:text-fd-accent-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fd-ring"
      >
        {copied ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
      </button>
      <span role="status" className="sr-only">
        {copied ? 'Copied' : ''}
      </span>
    </div>
  );
}
