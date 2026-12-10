"use client";

import { SettingsBtn, SettingsSection, settingsUi } from "@/components/settings/settings-ui";
import {
  COMMANDS,
  COMMAND_CATEGORIES,
  type CommandCategory,
  type CommandId,
} from "@/lib/commands";
import {
  findShortcutConflict,
  resetAllShortcuts,
  resetCategoryShortcuts,
  resetCommandShortcut,
  setCommandShortcut,
  useCommandShortcuts,
  type ShortcutConflict,
} from "@/lib/shortcut-bindings";
import { chordFromEvent, formatShortcut } from "@/lib/shortcuts";
import { useWorkspaceDocument } from "@/lib/workspaces";
import { useEffect, useMemo, useState } from "react";

function describe(clash: ShortcutConflict, recording: boolean): string {
  const owner =
    clash.kind === "command"
      ? `Already used by “${clash.label}”.`
      : `Reserved by the chart — “${clash.label}”.`;
  return recording ? `${owner} Press another key, or Esc to cancel.` : owner;
}

/**
 * Shortcuts editor embedded in global Settings. Rows come from the command
 * registry only — there is no second list of bindings to keep in sync.
 */
export function KeyboardShortcutsPanel({ active }: { active: boolean }) {
  const shortcuts = useCommandShortcuts();
  const workspaceDocument = useWorkspaceDocument();
  const [recording, setRecording] = useState<CommandId | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);

  useEffect(() => {
    if (!active) {
      setRecording(null);
      setConflict(null);
    }
  }, [active]);

  useEffect(() => {
    if (!active || !recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecording(null);
        setConflict(null);
        return;
      }
      const chord = chordFromEvent(e);
      if (!chord) return;
      const clash = findShortcutConflict(shortcuts, chord, recording);
      if (clash) {
        setConflict(describe(clash, true));
        return;
      }
      setCommandShortcut(recording, chord);
      setRecording(null);
      setConflict(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [active, recording, shortcuts]);

  const groups = useMemo(
    () =>
      COMMAND_CATEGORIES.map((category) => ({
        category,
        defs: COMMANDS.filter((command) => command.category === category),
      })).filter((group) => group.defs.length > 0),
    [],
  );

  const clear = (id: CommandId) => {
    setRecording(null);
    setConflict(null);
    setCommandShortcut(id, null);
  };

  const resetCategory = (category: CommandCategory) => {
    setRecording(null);
    setConflict(null);
    resetCategoryShortcuts(category);
  };

  const workspaceLine = workspaceDocument.items.length
    ? `${workspaceDocument.items.length} saved workspace${
        workspaceDocument.items.length === 1 ? "" : "s"
      } — Alt + 1 through Alt + ${Math.min(9, workspaceDocument.items.length)} follow the top-bar order.`
    : "Your first workspace will appear in slot 1.";

  return (
    <>
      <div className="mb-5 rounded-[6px] border border-(--app-border) bg-(--app-bg) px-3 py-3">
        <div className="flex items-center gap-2 text-[13px] font-semibold text-(--app-text)">
          <span className="flex h-6 w-6 items-center justify-center rounded-[4px] bg-(--app-hover) text-[11px]">
            ⌘
          </span>
          Keyboard controls
        </div>
        <p className={`${settingsUi.muted} mt-1.5`}>
          Customize an action by clicking its key, then pressing a new combination. Esc cancels
          recording.
        </p>
        <p className={`${settingsUi.muted} mt-1`}>
          These bindings are global: they apply to every workspace and survive reloads.
        </p>
      </div>
      {conflict && (
        <p className="mb-3 rounded-[4px] bg-(--app-hover) px-3 py-2 text-[12px] text-[var(--app-down)]">
          {conflict}
        </p>
      )}
      {groups.map(({ category, defs }) => (
        <SettingsSection key={category} title={category}>
          <div className="grid grid-cols-1 gap-1.5 md:grid-cols-2">
            {defs.map((def) => {
              const chord = shortcuts[def.id];
              const isRec = recording === def.id;
              return (
                <div
                  key={def.id}
                  className="flex min-h-[48px] items-center justify-between gap-3 rounded-[5px] border border-(--app-border) bg-(--app-bg) px-2.5 py-2 transition-colors hover:border-(--app-muted)"
                >
                  <span className={`${settingsUi.text} min-w-0 truncate`}>{def.label}</span>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setConflict(null);
                        setRecording(isRec ? null : def.id);
                      }}
                      className={`min-w-[108px] rounded-[4px] border px-2 py-2 text-[12px] font-medium tabular-nums ${
                        isRec
                          ? "border-white bg-(--app-hover) text-white"
                          : "border-[var(--app-border)] bg-(--app-hover) text-(--app-text) hover:border-[var(--app-muted)]"
                      }`}
                    >
                      {isRec ? "Press keys…" : formatShortcut(chord)}
                    </button>
                    <button
                      type="button"
                      title="Clear"
                      className="rounded-[4px] px-2 py-1 text-[11px] text-(--app-muted) hover:bg-(--app-hover) hover:text-(--app-text)"
                      onClick={() => clear(def.id)}
                    >
                      Clear
                    </button>
                    <button
                      type="button"
                      title="Reset this command"
                      className="rounded-[4px] px-2 py-1 text-[11px] text-(--app-muted) hover:bg-(--app-hover) hover:text-(--app-text)"
                      onClick={() => {
                        setRecording(null);
                        setConflict(null);
                        resetCommandShortcut(def.id);
                      }}
                    >
                      Reset
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
          {category === "Workspaces" ? (
            <p className={`${settingsUi.muted} mt-1`}>{workspaceLine}</p>
          ) : null}
          <div className="flex justify-end">
            <button
              type="button"
              className="rounded-[4px] px-2 py-1 text-[11px] text-(--app-muted) hover:bg-(--app-hover) hover:text-(--app-text)"
              onClick={() => resetCategory(category)}
            >
              Reset {category.toLowerCase()} shortcuts
            </button>
          </div>
        </SettingsSection>
      ))}
      <div className="mt-2">
        <SettingsBtn
          variant="ghost"
          onClick={() => {
            setRecording(null);
            setConflict(null);
            resetAllShortcuts();
          }}
        >
          Reset all shortcuts
        </SettingsBtn>
      </div>
    </>
  );
}
