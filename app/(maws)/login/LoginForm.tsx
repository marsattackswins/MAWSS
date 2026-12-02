"use client";

import { useState, useEffect, type FormEvent } from "react";

type LoginErrorBody = { error?: { code?: string; message?: string } };

function errorMessage(status: number, body: LoginErrorBody | null): string {
  if (status === 429) return "Too many attempts. Wait a while and try again.";
  if (body?.error?.message) return body.error.message;
  if (status === 401 || body?.error?.code === "bad_credentials") return "Invalid operator password.";
  return "Sign-in is unavailable. Try again later.";
}

export function LoginForm({ next = "/" }: { next?: string }) {
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [isSetupMode, setIsSetupMode] = useState(false);
  const [configured, setConfigured] = useState(true);
  const [canSetup, setCanSetup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/auth/setup")
      .then((res) => res.json())
      .then((data: { configured?: boolean; canSetup?: boolean }) => {
        if (typeof data.configured === "boolean") setConfigured(data.configured);
        if (typeof data.canSetup === "boolean") setCanSetup(data.canSetup);
        if (data.canSetup && !data.configured) {
          setIsSetupMode(true);
        }
      })
      .catch(() => {});
  }, []);

  const handleSignIn = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ password }),
      });
      if (response.ok) {
        window.location.href = next;
        return;
      }
      const body = (await response.json().catch(() => null)) as LoginErrorBody | null;
      setError(errorMessage(response.status, body));
    } catch {
      setError("Sign-in is unavailable. Try again later.");
    } finally {
      setBusy(false);
    }
  };

  const handleSetup = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    if (newPassword.length < 4) {
      setError("Password must be at least 4 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("Passwords do not match.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/auth/setup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ password: newPassword }),
      });
      if (response.ok) {
        window.location.href = next;
        return;
      }
      const body = (await response.json().catch(() => null)) as LoginErrorBody | null;
      setError(errorMessage(response.status, body));
    } catch {
      setError("Failed to save password. Try again later.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <main
      className="flex min-h-screen items-center justify-center"
      style={{ background: "var(--maws-bg)", color: "var(--maws-text)" }}
    >
      <div
        className="w-[340px] rounded-[8px] border p-6"
        style={{ borderColor: "var(--maws-border)", background: "var(--maws-elevated)" }}
      >
        {isSetupMode ? (
          <form onSubmit={handleSetup}>
            <div className="mb-1 text-[13px] font-semibold">Choose your operator password</div>
            <div className="mb-4 text-[12px] text-[var(--maws-muted)]">
              Choose any password you like. It will be saved automatically to your local settings for future logins.
            </div>

            <label className="mb-1 block text-[12px] text-[var(--maws-muted)]" htmlFor="setup-new-password">
              Password
            </label>
            <input
              id="setup-new-password"
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="mb-3 h-9 w-full rounded-[4px] border px-3 text-[13px] outline-none"
              style={{
                borderColor: "var(--maws-border)",
                background: "var(--maws-bg)",
                color: "var(--maws-text)",
              }}
            />

            <label className="mb-1 block text-[12px] text-[var(--maws-muted)]" htmlFor="setup-confirm-password">
              Confirm Password
            </label>
            <input
              id="setup-confirm-password"
              type="password"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              className="mb-3 h-9 w-full rounded-[4px] border px-3 text-[13px] outline-none"
              style={{
                borderColor: "var(--maws-border)",
                background: "var(--maws-bg)",
                color: "var(--maws-text)",
              }}
            />

            {error ? (
              <div role="alert" className="mb-3 text-[12px] text-[var(--app-down)]">
                {error}
              </div>
            ) : null}

            <button
              type="submit"
              disabled={busy || newPassword.length === 0}
              className="h-9 w-full rounded-[4px] text-[13px] font-semibold disabled:opacity-60 cursor-pointer"
              style={{ background: "var(--app-accent)", color: "#fff" }}
            >
              {busy ? "Saving…" : "Save password & sign in"}
            </button>

            {configured ? (
              <button
                type="button"
                onClick={() => {
                  setIsSetupMode(false);
                  setError(null);
                }}
                className="mt-3 block w-full text-center text-[12px] text-[var(--maws-muted)] hover:underline cursor-pointer"
              >
                Back to sign in
              </button>
            ) : null}
          </form>
        ) : (
          <form onSubmit={handleSignIn}>
            <div className="mb-1 text-[13px] font-semibold">MAWS operator sign-in</div>
            <div className="mb-4 text-[12px] text-[var(--maws-muted)]">
              Trading endpoints require the operator credential.
            </div>

            <label className="mb-1 block text-[12px] text-[var(--maws-muted)]" htmlFor="op-password">
              Password
            </label>
            <input
              id="op-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="mb-3 h-9 w-full rounded-[4px] border px-3 text-[13px] outline-none"
              style={{
                borderColor: "var(--maws-border)",
                background: "var(--maws-bg)",
                color: "var(--maws-text)",
              }}
            />

            {error ? (
              <div role="alert" className="mb-3 text-[12px] text-[var(--app-down)]">
                {error}
              </div>
            ) : null}

            <button
              type="submit"
              disabled={busy || password.length === 0}
              className="h-9 w-full rounded-[4px] text-[13px] font-semibold disabled:opacity-60 cursor-pointer"
              style={{ background: "var(--app-accent)", color: "#fff" }}
            >
              {busy ? "Signing in…" : "Sign in"}
            </button>

            {canSetup ? (
              <button
                type="button"
                onClick={() => {
                  setIsSetupMode(true);
                  setError(null);
                  setNewPassword("");
                  setConfirmPassword("");
                }}
                className="mt-3 block w-full text-center text-[12px] text-[var(--app-accent)] hover:underline cursor-pointer"
              >
                First-time setup / Reset password
              </button>
            ) : null}
          </form>
        )}
      </div>
    </main>
  );
}
