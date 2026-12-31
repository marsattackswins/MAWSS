"use client";

import { useEffect, useState } from "react";

import { liveApi } from "@/lib/live/api";
import { useLiveStore } from "@/lib/live/store";

type Caps = {
  maxOrderNotionalUsd: number;
  maxGrossExposureUsd: number;
  maxOpenPositions: number;
  dailyLossPct: number;
};

/** View/edit risk caps and the per-profile fastExecution toggle. */
export function RiskExecutionPanel() {
  const attached = useLiveStore((s) => s.attached);
  const setRiskCaps = useLiveStore((s) => s.setRiskCaps);
  const setFastExecution = useLiveStore((s) => s.setFastExecution);
  const [open, setOpen] = useState(false);
  const [caps, setCaps] = useState<Caps | null>(null);
  const [fast, setFast] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      const res = await liveApi.risk();
      setCaps(res.limits);
      setFast(res.fastExecution);
      setRiskCaps(res.limits);
      setFastExecution(res.fastExecution);
      setOpen(true);
      setMessage(null);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load risk limits");
    }
  };

  useEffect(() => {
    if (!attached) {
      setOpen(false);
      setCaps(null);
    }
  }, [attached]);

  const save = async () => {
    if (!caps) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await liveApi.updateRisk(caps);
      setCaps(res.limits);
      setFast(res.fastExecution);
      setRiskCaps(res.limits);
      setFastExecution(res.fastExecution);
      setMessage("Saved for this profile.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save risk limits");
    } finally {
      setBusy(false);
    }
  };

  const toggleFast = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await liveApi.updateRisk({ fastExecution: !fast });
      setFast(res.fastExecution);
      setFastExecution(res.fastExecution);
      setMessage(`Fast execution ${res.fastExecution ? "ON" : "OFF"}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not switch execution mode");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border-b border-(--app-border) bg-(--app-panel) px-4 py-2 text-[length:var(--app-fs-11)]">
      <div className="flex items-center justify-between gap-3">
        <span className="font-semibold text-(--app-text)">Risk caps and execution</span>
        {!open ? (
          <button
            type="button"
            data-testid="risk-settings-open"
            className="rounded border border-(--app-border) px-2 py-0.5 text-(--app-text) hover:bg-(--app-hover)"
            onClick={() => { void load(); }}
            disabled={!attached}
            title={attached ? "View or edit active risk caps" : "Connect a profile first"}
          >
            {attached ? "Open" : "Not connected"}
          </button>
        ) : (
          <button
            type="button"
            className="rounded border border-(--app-border) px-2 py-0.5 text-(--app-muted) hover:bg-(--app-hover)"
            onClick={() => setOpen(false)}
          >
            Hide
          </button>
        )}
      </div>
      {open && caps ? (
        <div data-testid="risk-settings-panel" className="mt-2 space-y-2">
          <div className="grid grid-cols-2 gap-2">
            {([
              ["maxOrderNotionalUsd", "Max notional per order (USD)"],
              ["maxGrossExposureUsd", "Max gross exposure (USD)"],
              ["maxOpenPositions", "Max open positions"],
              ["dailyLossPct", "Daily loss stop (%)"],
            ] as Array<[keyof Caps, string]>).map(([key, label]) => (
              <label key={key} className="flex flex-col gap-0.5 text-(--app-muted)">
                {label}
                <input
                  aria-label={label}
                  data-testid={`risk-input-${key}`}
                  type="number"
                  min={1}
                  step={key === "dailyLossPct" ? 0.5 : 1}
                  value={caps[key]}
                  onChange={(e) => setCaps({ ...caps, [key]: Number(e.target.value) })}
                  className="rounded border border-(--app-border) bg-(--app-bg) px-1.5 py-0.5 text-(--app-text)"
                />
              </label>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="risk-settings-save"
              disabled={busy}
              onClick={() => { void save(); }}
              className="rounded border border-(--app-border) px-2 py-0.5 text-(--app-text) hover:bg-(--app-hover) disabled:opacity-50"
            >
              Save caps
            </button>
            <button
              type="button"
              data-testid="fast-execution-toggle"
              aria-pressed={fast}
              disabled={busy}
              onClick={() => { void toggleFast(); }}
              className="rounded border border-(--app-border) px-2 py-0.5 text-(--app-text) hover:bg-(--app-hover) disabled:opacity-50"
            >
              Fast execution: {fast ? "ON" : "OFF"}
            </button>
            <span className="text-(--app-muted)">Saved per profile; blocked while a position or open order exists.</span>
          </div>
          {message ? <div className="text-[var(--app-up)]" data-testid="risk-settings-message">{message}</div> : null}
          {error ? <div className="text-[var(--app-down)]" data-testid="risk-settings-error">{error}</div> : null}
        </div>
      ) : null}
      {error && !open ? <div className="mt-1 text-[var(--app-down)]">{error}</div> : null}
    </div>
  );
}
