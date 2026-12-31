"use client";

import { ProfileAuthDialog } from "@/components/trading/ProfileAuthDialog";
import { liveApi, LiveApiError, LiveAuthError, setCsrf } from "@/lib/live/api";
import {
  disconnectLiveBroker,
  profileErrorMessage,
  redirectToLogin,
  switchLiveProfile,
} from "@/lib/live/bridge";
import { useLiveStore } from "@/lib/live/store";
import type { LiveProfileId } from "@/lib/live/types";
import { useAppStore } from "@/lib/store";
import { Check, LogOut, Unplug } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";

function BinanceIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="#f0b90b" className="shrink-0" aria-hidden="true">
      <path d="M7.0679 12L5.03779 14.0301L3.00256 12L5.03268 9.96989L7.0679 12ZM12.0026 7.06534L15.485 10.5477L17.5151 8.51761L12.0026 3L6.48495 8.51761L8.51506 10.5477L12.0026 7.06534ZM18.9673 9.96989L16.9372 12L18.9673 14.0301L20.9975 12L18.9673 9.96989ZM12.0026 16.9347L8.52018 13.4523L6.49006 15.4824L12.0026 21L17.5151 15.4824L15.485 13.4523L12.0026 16.9347ZM12.0026 14.0301L14.0327 12L12.0026 9.96989L9.96734 12L12.0026 14.0301Z" />
    </svg>
  );
}

export type ProfileConnectTriggerState = { open: boolean; toggle: () => void };

/**
 * The "select a trading profile" control: Testnet / Live menu, operator
 * sign-in prompt, and the production confirmation step. Used by the journal
 * pane.
 */
export function ProfileConnectMenu({
  trigger,
  menuClassName = "right-0 w-[240px]",
  menuStyle,
  closeWhen = false,
  showSessionActions = false,
  anchorFixed = false,
}: {
  trigger: (state: ProfileConnectTriggerState) => ReactNode;
  menuClassName?: string;
  menuStyle?: CSSProperties;
  /** When true, an open menu closes (for example another menu took over). */
  closeWhen?: boolean;
  /** Show Disconnect and Log out actions below the trading profiles. */
  showSessionActions?: boolean;
  /** Position the menu fixed to the viewport so overflow-auto parents never clip it. */
  anchorFixed?: boolean;
}) {
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [fixedStyle, setFixedStyle] = useState<CSSProperties | undefined>(undefined);
  const menuRef = useRef<HTMLDivElement>(null);
  const connectedBroker = useAppStore((s) => s.connectedBroker);
  const liveProfileId = useLiveStore((s) => s.profileId);
  const liveAttached = useLiveStore((s) => s.attached);
  const isConnected = connectedBroker === "binance" && liveAttached;

  const toggleDropdown = () => {
    setDropdownOpen((prev) => {
      const next = !prev;
      if (next && anchorFixed && menuRef.current) {
        const rect = menuRef.current.getBoundingClientRect();
        const width = 236;
        const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
        const spaceBelow = window.innerHeight - rect.bottom;
        const openUpward = spaceBelow < 220 && rect.top > spaceBelow;
        setFixedStyle(
          openUpward
            ? {
                position: "fixed",
                left,
                bottom: window.innerHeight - rect.top + 4,
                top: "auto",
                width,
                zIndex: 120,
              }
            : {
                position: "fixed",
                left,
                top: rect.bottom + 4,
                width,
                zIndex: 120,
              },
        );
      }
      return next;
    });
  };

  useEffect(() => {
    if (closeWhen) setDropdownOpen(false);
  }, [closeWhen]);

  useEffect(() => {
    if (!dropdownOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (!menuRef.current?.contains(target)) setDropdownOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDropdownOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [dropdownOpen]);

  const [authTarget, setAuthTarget] = useState<LiveProfileId | null>(null);
  const [authPassword, setAuthPassword] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [productionConfirmation, setProductionConfirmation] = useState(false);
  const [productionChecked, setProductionChecked] = useState(false);

  const startSwitch = async (profileId: LiveProfileId, confirmProduction = false) => {
    try {
      const result = await switchLiveProfile(profileId, confirmProduction);
      if (result === "error") {
        const current = useLiveStore.getState();
        useLiveStore.getState().notify("error", current.managerError ?? profileErrorMessage(current.reasonCode));
      }
    } catch (error: unknown) {
      useLiveStore.getState().notify(
        "error",
        error instanceof LiveApiError ? profileErrorMessage(error.code) : "Server profile status is unavailable."
      );
    }
  };

  const authenticateForProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!authTarget || authBusy || authPassword.length === 0) return;
    const target = authTarget;
    setAuthBusy(true);
    setAuthError(null);
    try {
      const session = await liveApi.login(authPassword);
      setCsrf(session.csrf);
      const response = await liveApi.profiles();
      const profile = response.profiles.find((item) => item.profileId === target);
      if (!profile?.configured) {
        setAuthError("That Binance profile is not configured on the server.");
        return;
      }
      setAuthTarget(null);
      setAuthPassword("");
      if (target === "binance-production") {
        setProductionChecked(false);
        setProductionConfirmation(true);
      } else {
        void startSwitch(target);
      }
    } catch (error: unknown) {
      if (error instanceof LiveAuthError) {
        setAuthError("Invalid operator password.");
      } else {
        setAuthError("Operator authentication is unavailable. Try again.");
      }
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSelectProfile = async (profileId: LiveProfileId) => {
    setDropdownOpen(false);
    try {
      const session = await liveApi.session();
      if (session.authenticated) {
        setCsrf(session.csrf ?? null);
        if (profileId === "binance-production") {
          setProductionChecked(false);
          setProductionConfirmation(true);
        } else {
          void startSwitch(profileId);
        }
        return;
      }
    } catch {
      // Fall through to authentication prompt
    }
    setAuthTarget(profileId);
    setAuthPassword("");
    setAuthError(null);
  };

  return (
    <div className="relative" ref={menuRef}>
      {trigger({ open: dropdownOpen, toggle: toggleDropdown })}

      {dropdownOpen && (
        <div
          className={`menu ${menuClassName}`}
          data-dropdown-open
          role="menu"
          style={anchorFixed ? { ...fixedStyle, ...menuStyle } : menuStyle}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="menu-section-title">Trading Profiles</div>
          <button
            type="button"
            className="menu-row flex w-full items-center gap-2 px-3 py-2 text-left"
            onClick={() => void handleSelectProfile("binance-testnet")}
          >
            <BinanceIcon />
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="text-[length:var(--app-fs-12)] font-medium text-(--app-text)">Testnet</span>
              <span className="truncate text-[length:var(--app-fs-11)] text-(--app-muted)">USDT-M Futures (Testnet)</span>
            </div>
            {isConnected && liveProfileId === "binance-testnet" ? (
              <Check size={13} className="shrink-0 text-[var(--app-up)]" />
            ) : (
              <span className="shrink-0 rounded bg-(--app-up)/15 px-2 py-1 text-[length:var(--app-fs-11)] font-semibold uppercase text-[var(--app-up)]">
                Test
              </span>
            )}
          </button>

          <button
            type="button"
            className="menu-row flex w-full items-center gap-2 px-3 py-2 text-left"
            onClick={() => void handleSelectProfile("binance-production")}
          >
            <BinanceIcon />
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="text-[length:var(--app-fs-12)] font-medium text-(--app-text)">Live</span>
              <span className="truncate text-[length:var(--app-fs-11)] text-(--app-muted)">USDT-M Futures (Live)</span>
            </div>
            {isConnected && liveProfileId === "binance-production" ? (
              <Check size={13} className="shrink-0 text-[#f0b90b]" />
            ) : (
              <span className="shrink-0 rounded bg-[#f0b90b]/15 px-2 py-1 text-[length:var(--app-fs-11)] font-semibold uppercase text-[#f0b90b]">
                Live
              </span>
            )}
          </button>

          {showSessionActions ? (
            <div className="mt-1 border-t pt-1" style={{ borderColor: "var(--app-border)" }}>
              {isConnected ? (
                <button
                  type="button"
                  className="menu-row flex w-full items-center gap-2 px-3 py-1.5 text-left text-[length:var(--app-fs-12)] text-(--app-muted) hover:text-(--app-text)"
                  onClick={() => {
                    setDropdownOpen(false);
                    void disconnectLiveBroker();
                  }}
                >
                  <Unplug size={13} className="shrink-0" />
                  <span>Disconnect broker</span>
                </button>
              ) : null}
              <button
                type="button"
                className="menu-row flex w-full items-center gap-2 px-3 py-1.5 text-left text-[length:var(--app-fs-12)] text-(--app-down)"
                onClick={() => {
                  setDropdownOpen(false);
                  void disconnectLiveBroker().finally(async () => {
                    await liveApi.logout().catch(() => undefined);
                    redirectToLogin();
                  });
                }}
              >
                <LogOut size={13} className="shrink-0" />
                <span>Log out</span>
              </button>
            </div>
          ) : null}
        </div>
      )}

      {authTarget ? (
        <ProfileAuthDialog
          profileId={authTarget}
          password={authPassword}
          error={authError}
          busy={authBusy}
          onPasswordChange={setAuthPassword}
          onCancel={() => {
            setAuthTarget(null);
            setAuthPassword("");
            setAuthError(null);
          }}
          onSubmit={authenticateForProfile}
        />
      ) : null}

      {productionConfirmation ? (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60"
          onMouseDown={() => {
            setProductionConfirmation(false);
            setProductionChecked(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="production-confirm-title"
            className="w-[430px] max-w-[calc(100vw-32px)] rounded-[8px] border border-(--app-warn)/50 bg-(--app-warn)/10 p-5 shadow-(--app-shadow-dialog)"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div id="production-confirm-title" className="text-[length:var(--app-fs-16)] font-semibold text-[var(--app-warn)]">
              You are connecting to Binance Live.
            </div>
            <p className="mt-3 text-[length:var(--app-fs-13)] leading-5 text-(--app-text)">This uses the server’s production credentials.</p>
            <p className="text-[length:var(--app-fs-13)] leading-5 text-(--app-text)">Existing orders and positions will not be cancelled or closed.</p>
            <p className="text-[length:var(--app-fs-13)] leading-5 text-(--app-text)">Switching may be blocked if exposure exists.</p>
            <label className="mt-4 flex cursor-pointer items-start gap-2 text-[length:var(--app-fs-12)] text-(--app-text)">
              <input
                type="checkbox"
                checked={productionChecked}
                onChange={(event) => setProductionChecked(event.target.checked)}
                className="mt-1 accent-[var(--app-warn)]"
              />
              <span>I understand and want to continue.</span>
            </label>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                className="rounded-[4px] px-3 py-2 text-[length:var(--app-fs-12)] text-(--app-muted) hover:bg-(--app-warn)/15 hover:text-(--app-text)"
                onClick={() => {
                  setProductionConfirmation(false);
                  setProductionChecked(false);
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!productionChecked}
                className="rounded-[4px] bg-[var(--app-warn)] px-3 py-2 text-[length:var(--app-fs-12)] font-semibold text-(--app-warn-ink) disabled:cursor-not-allowed disabled:opacity-40"
                onClick={() => {
                  setProductionConfirmation(false);
                  void startSwitch("binance-production", true);
                }}
              >
                Connect Production
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
