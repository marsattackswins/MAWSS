"use client";

/**
 * SettingsModal.tsx — Unified command and shortcut center.
 *
 * The ONE global settings panel is Vela's native settings dialog (top-bar gear
 * icon): its built-in tabs plus the full MAWS host-section set contributed by
 * `mawsHostSections()` (Status line, Labels and Alerts inside Scales and lines,
 * Chart chrome, Theme with app colors, Trading, Event sources). Chart cosmetics
 * follow the store↔Vela
 * bridge in `lib/vela-chart-settings.ts`, so editing there persists and applies
 * everywhere.
 *
 * The command registry powers the runnable action list; this modal adds the
 * live key-capture controls that cannot be expressed as Vela host-section rows.
 */

import { KeyboardShortcutsPanel } from "@/components/settings/KeyboardShortcutsPanel";
import { RiskExecutionPanel } from "@/components/settings/RiskExecutionPanel";
import { useAppStore } from "@/lib/store";
import type { CommandId } from "@/lib/commands";
import { useDialogDismiss } from "@/components/ui/dialog-frame";
import { useEffect, useState } from "react";

export function SettingsModal({
  onRunCommand,
}: {
  onRunCommand: (id: CommandId) => void;
}) {
  const open = useAppStore((s) => s.settingsOpen);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const [shortcutRecording, setShortcutRecording] = useState(false);
  const [categoryMenuOpen, setCategoryMenuOpen] = useState(false);
  const close = () => setSettingsOpen(false);

  useDialogDismiss(open, close, () => !shortcutRecording && !categoryMenuOpen);
  useEffect(() => {
    if (!open) {
      setShortcutRecording(false);
      setCategoryMenuOpen(false);
    }
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-3 backdrop-blur-[3px] sm:p-5"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        data-settings-panel
        data-dropdown-open
        role="dialog"
        aria-modal="true"
        aria-labelledby="command-center-title"
        className="selection:bg-(--app-hover) selection:text-(--app-text) flex h-[min(760px,calc(100vh-24px))] w-fit min-w-[min(560px,calc(100vw-24px))] max-w-[min(900px,calc(100vw-24px))] flex-col overflow-hidden rounded-[12px] border border-(--app-border) bg-(--app-elevated) shadow-(--app-shadow-dialog)"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="flex min-h-0 flex-1 flex-col bg-(--app-panel)">
          <RiskExecutionPanel />
          <KeyboardShortcutsPanel
            active
            onRunCommand={onRunCommand}
            onClose={close}
            onRecordingChange={setShortcutRecording}
            onCategoryMenuChange={setCategoryMenuOpen}
          />
        </div>
      </div>
    </div>
  );
}
