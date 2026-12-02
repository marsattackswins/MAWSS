"use client";

import { Power, Play, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@journal/components/ui/button";
import { Card, CardContent } from "@journal/components/ui/card";

type PowerStatus = {
  running: boolean;
  desired: "on" | "off";
  timestamp: number;
};

/**
 * "App power" control for the Operations Console.
 *
 * Stop = write desired=off for the supervisor, then gracefully shut the app
 * down (same path as Ctrl+C). While the app is down, the supervisor binds the
 * app port itself, so this component polls the same origin and renders a
 * stopped screen with a Start button once the supervisor answers. Starting
 * hands the port back to the real app and the page reloads into /admin.
 */
export default function AppPowerControl() {
  const [status, setStatus] = useState<PowerStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [stoppedScreen, setStoppedScreen] = useState(false);
  const pollRef = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/admin/power", { cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<PowerStatus>) : null))
      .then((data) => {
        if (!cancelled && data) setStatus(data);
      })
      .catch(() => {
        // Panel stays inert when the endpoint is unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const start = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      // Only call /start when the SUPERVISOR is answering this origin. If the
      // app itself is still up (desired flip failed, bare start, takeover port
      // busy), /start would 404 on the app. running=true => the app is already
      // back; just reload. refused => no supervisor holding the port either;
      // tell the operator to start from the terminal.
      const probe = await fetch("/api/admin/power", { cache: "no-store" })
        .then((r) => (r.ok ? (r.json() as Promise<PowerStatus>) : null))
        .catch(() => null);
      if (probe?.running === true) {
        window.location.reload();
        return;
      }
      if (!probe) {
        throw new Error(
          "Nothing is serving this URL — start the app from the terminal (npm start) or via the supervisor control page on port 3001.",
        );
      }
      const res = await fetch("/start", { method: "POST" });
      if (!res.ok) throw new Error(`Start failed (${res.status})`);
      // The takeover listener closes while the app boots, so connections are
      // refused for a few seconds; poll until the real app answers.
      const deadline = Date.now() + 90_000;
      const poll = async () => {
        try {
          const s = await fetch("/api/admin/power", { cache: "no-store" }).then(
            (r) => (r.ok ? (r.json() as Promise<PowerStatus>) : null),
          );
          if (s?.running === true) {
            window.location.reload();
            return;
          }
        } catch {
          // Expected while the port changes owners.
        }
        if (Date.now() < deadline) {
          pollRef.current = window.setTimeout(poll, 1_000);
        } else {
          setError("The app did not come back within 90 seconds — check the server terminal.");
          setBusy(false);
        }
      };
      pollRef.current = window.setTimeout(poll, 1_000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Start failed");
      setBusy(false);
    }
  }, []);

  useEffect(() => () => {
    if (pollRef.current !== null) window.clearTimeout(pollRef.current);
  }, []);

  const stop = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      // Mutations require the per-session CSRF header.
      let csrf: string | null = null;
      try {
        const session = await fetch("/api/auth/session", { cache: "no-store" }).then(
          (res) => (res.ok ? (res.json() as Promise<{ csrf?: string }>) : null),
        );
        csrf = session?.csrf ?? null;
      } catch {
        // Without a session token the mutation fails below with 403.
      }

      const res = await fetch("/api/admin/power", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(csrf ? { "x-maws-csrf": csrf } : {}),
        },
        credentials: "same-origin",
        body: JSON.stringify({ confirm: "STOP" }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        throw new Error(body?.error?.message ?? `Stop failed (${res.status})`);
      }
      // The app is going down. The supervisor's takeover listener will answer
      // this origin shortly; poll until it does, then show the power screen.
      // If the origin stops answering entirely (bare start, no supervisor),
      // still show the screen — it explains how to start again.
      setStoppedScreen(true);
      const deadline = Date.now() + 30_000;
      const poll = async () => {
        try {
          const s = await fetch("/api/admin/power", { cache: "no-store" }).then(
            (r) => (r.ok ? (r.json() as Promise<PowerStatus>) : null),
          );
          if (s && s.running === false) {
            setBusy(false);
            setConfirming(false);
            return;
          }
        } catch {
          // App not down yet, or the port is mid-handover.
        }
        if (Date.now() < deadline) {
          pollRef.current = window.setTimeout(poll, 1000);
        } else {
          setBusy(false);
        }
      };
      pollRef.current = window.setTimeout(poll, 1500);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Stop failed");
      setBusy(false);
      setConfirming(false);
    }
  }, []);

  if (stoppedScreen) {
    return (
      <Card>
        <CardContent className="p-6 text-center">
          <div className="text-lg font-semibold text-warn">App stopped</div>
          <p className="mt-1 text-sm text-muted-foreground">
            The server shut down gracefully. Press start to bring it back — the page reloads into the console when the app is healthy again.
          </p>
          <Button type="button" size="sm" className="mt-4" onClick={() => void start()} disabled={busy}>
            <Play />
            {busy ? "Starting…" : "Start app"}
          </Button>
          {error && <p className="mt-3 text-xs text-loss">{error}</p>}
        </CardContent>
      </Card>
    );
  }

  return (
    <div>
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-loss/40 bg-loss/10 px-3 py-2">
          <TriangleAlert className="h-4 w-4 text-loss" />
          <span className="text-sm">Stop the app and release the broker stream lease?</span>
          <Button type="button" variant="destructive" size="sm" onClick={() => void stop()} disabled={busy}>
            {busy ? "Stopping…" : "Confirm stop"}
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => setConfirming(false)} disabled={busy}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setConfirming(true)}
          disabled={busy || status?.desired === "off"}
          title="Gracefully stop the MAWS app (the supervisor keeps running and can start it again)"
        >
          <Power />
          {busy ? "Stopping…" : "Stop app"}
        </Button>
      )}
      {error && <p className="mt-1 text-xs text-loss">{error}</p>}
    </div>
  );
}
