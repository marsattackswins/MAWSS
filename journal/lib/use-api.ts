"use client";

import { startTransition, useCallback, useEffect, useRef, useState } from "react";
import { acquireJson } from "./api-request";
import { withBasePath } from "./base-path";

export interface ApiState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  refresh: () => void;
}

/**
 * Last successful payload per URL for this tab session, newest last. Every journal
 * page is a separate client page, so without this each visit starts at "no data"
 * and paints a skeleton that is replaced the moment the request lands - a visible
 * flash on every tab click. Entries stay in memory only (never written anywhere),
 * are bounded, and every mount still revalidates, so figures cannot go stale.
 */
const SNAPSHOTS = new Map<string, unknown>();
const SNAPSHOT_LIMIT = 16;

function readSnapshot<T>(url: string | null): T | undefined {
  if (!url) return undefined;
  return SNAPSHOTS.get(url) as T | undefined;
}

function writeSnapshot(url: string, body: unknown) {
  SNAPSHOTS.delete(url);
  SNAPSHOTS.set(url, body);
  if (SNAPSHOTS.size > SNAPSHOT_LIMIT) {
    const oldest = SNAPSHOTS.keys().next().value;
    if (oldest !== undefined) SNAPSHOTS.delete(oldest);
  }
}

/** Deduplicate concurrent reads and cancel requests when their last consumer leaves. */
export const useApi = <T>(url: string | null): ApiState<T> => {
  const [data, setData] = useState<T | null>(() => readSnapshot<T>(url) ?? null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(Boolean(url) && readSnapshot<T>(url) === undefined);
  const [tick, setTick] = useState(0);
  const [dataUrl, setDataUrl] = useState(url);
  const seededUrl = useRef<string | null>(url);

  useEffect(() => {
    if (!url) {
      setData(null);
      setError(null);
      setLoading(false);
      setDataUrl(null);
      return;
    }
    let cancelled = false;
    // Seed from the last visit only when the URL changes. A refresh() keeps the
    // values already on screen (a row just deleted must not reappear while the
    // fresh response is in flight).
    if (seededUrl.current !== url) {
      seededUrl.current = url;
      setError(null);
      const snapshot = readSnapshot<T>(url);
      if (snapshot === undefined) {
        setLoading(true);
      } else {
        setData(snapshot);
        setDataUrl(url);
        setLoading(false);
      }
    } else {
      setLoading(true);
      setError(null);
    }
    const request = acquireJson<T>(url);
    request.promise
      .then((body) => {
        if (cancelled) return;
        // Render fresh data as a transition so React yields to the browser mid-render
        // instead of blocking the main thread for the whole page.
        startTransition(() => {
          writeSnapshot(url, body);
          setData(body);
          setDataUrl(url);
          setError(null);
          setLoading(false);
        });
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : "Network error");
          setData(null);
          setDataUrl(url);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
      request.release();
    };
  }, [url, tick]);

  const refresh = useCallback(() => setTick((value) => value + 1), []);
  const current = dataUrl === url;
  return {
    data: current ? data : null,
    error: current ? error : null,
    loading: Boolean(url) && (!current || loading),
    refresh,
  };
};

export const postJson = async <T = unknown>(
  url: string,
  body: unknown,
  method: "POST" | "PATCH" | "PUT" | "DELETE" = "POST",
): Promise<T> => {
  const response = await fetch(withBasePath(url), {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status})`);
  return data;
};
