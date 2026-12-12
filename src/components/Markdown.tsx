import { lazy, Suspense } from "react";

/**
 * The markdown renderer, split into its own chunk.
 *
 * `react-markdown` plus the syntax highlighter is the largest UI dependency
 * that is not needed to paint a window: a fresh install has no messages, and
 * even a restored chat can show its first frame before this arrives. App
 * preloads the chunk after first paint, so the plain-text fallback is only
 * visible if a message renders in that window.
 */
const Renderer = lazy(() =>
  import("./MarkdownRenderer").then((m) => ({ default: m.MarkdownRenderer })),
);

export function Markdown({ children }: { children: string }) {
  return (
    <Suspense fallback={<div className="md">{children}</div>}>
      <Renderer>{children}</Renderer>
    </Suspense>
  );
}
