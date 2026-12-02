"use client";

import type { ReactNode } from "react";

/**
 * Page surface for the journal routes. It intentionally does no animation:
 * navigation already keeps the current page on screen until the destination is
 * ready, and a fade on top of that read as a flicker (dim, then brighten) rather
 * than a transition. Swapping the committed page in at full opacity is the
 * smoothest thing the router can show.
 */
export function PageTransition({ children }: { children: ReactNode }) {
  return (
    <main className="journal-main min-w-0 flex-1" data-page-transition>
      {children}
    </main>
  );
}
