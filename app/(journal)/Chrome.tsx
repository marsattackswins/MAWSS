"use client";

import { usePathname } from "next/navigation";
import { Shell } from "@journal/components/shell";

/**
 * The journal's chrome. The Operations Console lives under the same root layout
 * (so it inherits the journal's stylesheet, tokens, tooltip provider and UI
 * components) but brings its own sidebar, so it renders without the journal's.
 */
export function Chrome({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  return pathname.startsWith("/admin") ? <>{children}</> : <Shell>{children}</Shell>;
}
