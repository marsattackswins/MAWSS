"use client";

import { useEffect, useLayoutEffect } from "react";

/**
 * Layout effect on the client (runs before the first paint, so a cached
 * order-flow snapshot never flashes a loading state), plain effect on the
 * server (avoids React's SSR warning).
 */
export const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;
