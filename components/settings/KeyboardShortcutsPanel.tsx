"use client";

import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  COMMANDS,
  COMMAND_CATEGORIES,
  type CommandCategory,
  type CommandId,
} from "@/lib/commands";
import {
  chordsEqual,
  formatShortcut,
  chordFromEvent,
} from "@/lib/shortcuts";
import {
  findShortcutConflict,
  resetAllShortcuts,
  resetCommandShortcut,
  setCommandShortcut,
  useCommandShortcuts,
  type ShortcutConflict,
} from "@/lib/shortcut-bindings";
import { ChevronDown, Pencil, RotateCcw, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

function describe(clash: ShortcutConflict): string {
  return clash.kind === "command"
    ? `Already assigned to “${clash.label}”. Try another combination.`
    : `Reserved by the chart for “${clash.label}”. Try another combination.`;
}

function ShortcutKeys({ shortcut }: { shortcut: string }) {
  return (
    <kbd
      aria-hidden="true"
      className="rounded-[4px] border border-(--app-border) bg-(--app-hover) px-2 py-1 font-mono text-[length:var(--app-fs-10)] font-medium text-(--app-text)"
    >
      {shortcut}
    </kbd>
  );
}

/**
 * Unified command runner and shortcut editor backed by the command registry.
 */
export function KeyboardShortcutsPanel({
  active,
  onRunCommand,
  onClose,
  onRecordingChange,
  onCategoryMenuChange,
}: {
  active: boolean;
  onRunCommand: (id: CommandId) => void;
  onClose: () => void;
  onRecordingChange?: (recording: boolean) => void;
  onCategoryMenuChange?: (open: boolean) => void;
}) {
  const shortcuts = useCommandShortcuts();
  const [recording, setRecording] = useState<CommandId | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [activeCategory, setActiveCategory] = useState<CommandCategory | null>(null);
  const [categoryMenuOpen, setCategoryMenuOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement | null>(null);
  // Land on the find field as soon as the command center opens.
  useEffect(() => {
    if (!active) return;
    searchRef.current?.focus();
    searchRef.current?.select();
  }, [active]);

  // ⌘K / Ctrl+K jumps to the find field, the same shortcut the chart settings use.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "k") return;
      e.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active]);

  useEffect(() => {
    if (!active) {
      setRecording(null);
      setConflict(null);
    }
  }, [active]);

  useEffect(() => {
    onRecordingChange?.(recording !== null);
  }, [recording, onRecordingChange]);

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
        setConflict(describe(clash));
        return;
      }
      setCommandShortcut(recording, chord);
      setRecording(null);
      setConflict(null);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [active, recording, shortcuts]);

  const groups = useMemo(
    () =>
      COMMAND_CATEGORIES.map((category) => ({
        category,
        defs: COMMANDS.filter((command) => command.category === category),
      })).filter((group) => group.category !== "Timeframe" && group.defs.length > 0),
    [],
  );

  const normalizedQuery = query.trim().toLowerCase();
  const visibleGroups = groups
    .filter((group) => !activeCategory || group.category === activeCategory)
    .map((group) => ({
      ...group,
      defs: normalizedQuery
        ? group.defs.filter(
            (def) =>
              def.label.toLowerCase().includes(normalizedQuery) ||
            (shortcuts[def.id] != null &&
              formatShortcut(shortcuts[def.id]).toLowerCase().includes(normalizedQuery)) ||
              group.category.toLowerCase().includes(normalizedQuery),
          )
        : group.defs,
    }))
    .filter((group) => group.defs.length > 0);

  const clear = (id: CommandId) => {
    setRecording(null);
    setConflict(null);
    setCommandShortcut(id, null);
  };

  const resetAll = () => {
    setRecording(null);
    setConflict(null);
    resetAllShortcuts();
  };

  const updateCategoryMenu = (open: boolean) => {
    setCategoryMenuOpen(open);
    onCategoryMenuChange?.(open);
  };

  const chooseCategory = (category: CommandCategory | null) => {
    setActiveCategory(category);
    if (category) setQuery("");
    setConflict(null);
    updateCategoryMenu(false);
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onClick={(event) => {
        const target = event.target instanceof Element ? event.target : null;
        if (categoryMenuOpen && !target?.closest("[data-category-menu]")) {
          updateCategoryMenu(false);
        }
      }}
    >
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="shrink-0">
            {/* Right padding 13px: the 15px icon inside the 28px button is inset 6.5px,
                so the icon's right edge lands on the same 20px line as the categories. */}
            <div className="flex items-center gap-2.5 border-b border-(--app-border)/70 bg-[color-mix(in_srgb,var(--app-text)_4.5%,var(--app-panel))] py-3 pl-5 pr-[13px]">
              <h1
                id="command-center-title"
                className="shrink-0 whitespace-nowrap text-[length:var(--app-fs-16)] font-semibold tracking-[0.2px] text-(--app-text)"
              >
                Command center
              </h1>
              <div className="command-center-search flex h-[34px] min-w-0 flex-1 items-center gap-2 rounded-[8px] border border-(--app-border) pl-3 pr-2 transition-colors">
                <Search size={14} aria-hidden="true" className="shrink-0 text-(--app-meta)" />
                <input
                  ref={searchRef}
                  id="command-center-search"
                  type="search"
                  aria-label="Search commands and shortcuts"
                  className="command-center-search-input min-w-0 flex-1 bg-transparent text-[length:var(--app-fs-13)] text-(--app-text) outline-none placeholder:text-(--app-meta)"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    if (event.target.value) setActiveCategory(null);
                    setConflict(null);
                  }}
                  placeholder="Search all commands"
                />
              </div>
              <div className="ml-auto inline-flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  aria-label="Reset shortcuts"
                  onClick={resetAll}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] text-(--app-meta) transition-colors hover:text-(--app-text) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50"
                >
                  <RotateCcw size={13} />
                </button>
                <button
                  type="button"
                  aria-label="Close command center"
                  onClick={onClose}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] text-(--app-muted) transition-colors hover:text-(--app-text) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50"
                >
                  <X size={15} />
                </button>
              </div>
            </div>
            <nav
              aria-label="Command categories"
              className="command-center-inline-categories flex items-center justify-between gap-1.5 overflow-x-auto border-b border-(--app-border) bg-[color-mix(in_srgb,var(--app-text)_2%,var(--app-panel))] py-2 pl-3 pr-5"
            >
                <button
                  type="button"
                  aria-pressed={activeCategory === null}
                  onClick={() => chooseCategory(null)}
                  className="command-center-category-tab h-[30px] shrink-0 whitespace-nowrap rounded-[6px] px-3.5 text-[length:var(--app-fs-12-5)] font-medium text-(--app-meta) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50"
                >
                  All
                </button>
                {groups.map(({ category }) => (
                  <button
                    key={category}
                    type="button"
                    aria-pressed={activeCategory === category}
                    onClick={() => chooseCategory(category)}
                    className="command-center-category-tab h-[30px] shrink-0 whitespace-nowrap rounded-[6px] px-3.5 text-[length:var(--app-fs-12-5)] font-medium text-(--app-meta) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50"
                  >
                    {category}
                  </button>
                ))}
              </nav>
              <div
                data-category-menu
                className="command-center-compact-categories border-b border-(--app-border) bg-[color-mix(in_srgb,var(--app-text)_2%,var(--app-panel))] px-5 py-2"
              >
                <DropdownMenu.Root
                  open={categoryMenuOpen}
                  onOpenChange={updateCategoryMenu}
                  modal={false}
                >
                  <DropdownMenu.Trigger asChild>
                    <button
                      type="button"
                      aria-label={`Command categories: ${activeCategory ?? "All"}`}
                      className="command-center-category-trigger flex h-7 w-[132px] items-center justify-between gap-2 rounded-[5px] border border-(--app-border) bg-(--app-hover) px-2 text-[length:var(--app-fs-10)] text-(--app-text) transition-colors hover:bg-(--app-elevated) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50"
                    >
                      <span className="truncate">{activeCategory ?? "All"}</span>
                      <ChevronDown
                        size={12}
                        aria-hidden="true"
                        className="shrink-0 text-(--app-meta)"
                      />
                    </button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content
                      data-category-menu
                      align="start"
                      side="bottom"
                      sideOffset={4}
                      collisionPadding={8}
                      className="z-[100] max-h-[min(360px,calc(100vh-32px))] min-w-[148px] overflow-y-auto rounded-[7px] border border-(--app-border) bg-(--app-elevated) p-1 text-(--app-text) shadow-(--app-shadow-menu) outline-none"
                    >
                      <DropdownMenu.RadioGroup
                        value={activeCategory ?? "All"}
                        onValueChange={(value) => {
                          const selected =
                            groups.find(({ category }) => category === value)
                              ?.category ?? null;
                          chooseCategory(selected);
                        }}
                      >
                        <DropdownMenu.RadioItem
                          value="All"
                          className={`command-center-category-item flex h-7 w-full items-center rounded-[5px] px-2.5 text-left text-[length:var(--app-fs-11)] outline-none transition-colors focus:bg-(--app-hover) focus:text-(--app-text) ${
                            activeCategory === null
                              ? "bg-(--app-hover) font-medium text-(--app-text)"
                              : "text-(--app-meta)"
                          }`}
                        >
                          All
                        </DropdownMenu.RadioItem>
                        {groups.map(({ category }) => (
                          <DropdownMenu.RadioItem
                            key={category}
                            value={category}
                            className={`command-center-category-item flex h-7 w-full items-center rounded-[5px] px-2.5 text-left text-[length:var(--app-fs-11)] outline-none transition-colors focus:bg-(--app-hover) focus:text-(--app-text) ${
                              activeCategory === category
                                ? "bg-(--app-hover) font-medium text-(--app-text)"
                                : "text-(--app-meta)"
                            }`}
                          >
                            {category}
                          </DropdownMenu.RadioItem>
                        ))}
                      </DropdownMenu.RadioGroup>
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>
              </div>
            {conflict ? (
              <p
                role="alert"
                className="mx-5 mb-1 mt-2.5 rounded-[6px] border border-(--app-down)/30 bg-(--app-down)/10 px-3 py-2 text-[length:var(--app-fs-11)] text-(--app-text)"
              >
                {conflict} <span className="text-(--app-meta)">Press Esc to cancel recording.</span>
              </p>
            ) : null}
          </div>

          {/* 12px side inset + 8px row padding = 20px text edge, matching the
              indicators panel rows; the list also keeps a 12px bottom margin. */}
          {/* Scrollbar gutter always reserved: the row overlay's right edge stays at
              12 px + 8 px gutter in every category, matching the category strip's
              pl-3 / pr-5 insets. */}
          <div className="mb-3 min-h-0 w-0 min-w-full flex-1 space-y-0.5 overflow-y-auto px-3 py-2 [scrollbar-gutter:stable]">
            {visibleGroups.length === 0 ? (
              <div className="flex min-h-[220px] flex-col items-center justify-center text-center">
                <Search size={20} className="mb-3 text-(--app-muted)" aria-hidden="true" />
                <p className="text-[length:var(--app-fs-13)] font-medium text-(--app-text)">No matching commands</p>
                <p className="mt-1 text-[length:var(--app-fs-11)] text-(--app-meta)">
                  Try another action or category.
                </p>
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  className="mt-3 rounded-[5px] px-2 py-1 text-[length:var(--app-fs-11)] font-medium text-(--app-text) hover:bg-(--app-hover)"
                >
                  Clear search
                </button>
              </div>
            ) : (
              <div className="space-y-0.5">
                {visibleGroups.map(({ category, defs }) => (
                  <section key={category} aria-label={`${category} commands`}>
                                              {defs.map((def) => {
                      const chord = shortcuts[def.id];
                      const isRecording = recording === def.id;
                      const hasCustomBinding = !chordsEqual(chord, def.defaultShortcut);
                      return (
                        <div
                          key={def.id}
                          className="group/shortcut grid min-h-[36px] grid-cols-[58px_minmax(0,1fr)_auto] items-center gap-2 rounded-[6px] px-2 transition-colors hover:bg-(--app-overlay) sm:grid-cols-[90px_minmax(0,1fr)_auto]"
                        >
                          <span className="truncate text-[length:var(--app-fs-10)] text-(--app-meta) sm:text-[length:var(--app-fs-11)]">
                            {category}
                          </span>
                          <button
                            type="button"
                            aria-label={`Run command: ${def.label}`}
                            onClick={() => onRunCommand(def.id)}
                            className="flex min-w-0 items-center rounded-[4px] py-1 text-left text-[length:var(--app-fs-11)] text-(--app-text) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50 sm:text-[length:var(--app-fs-12)]"
                          >
                            <span className="min-w-0 truncate">{def.label}</span>
                          </button>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              title={
                                isRecording
                                  ? "Press a key combination; Esc cancels"
                                  : chord
                                    ? "Edit shortcut"
                                    : "Assign shortcut"
                              }
                              aria-label={
                                isRecording
                                  ? `Recording shortcut for ${def.label}`
                                  : chord
                                    ? `Change shortcut for ${def.label}, currently ${formatShortcut(chord)}`
                                    : `Assign shortcut for ${def.label}`
                              }
                              onClick={() => {
                                setConflict(null);
                                setRecording(isRecording ? null : def.id);
                              }}
                              className={`flex h-6 min-w-[58px] items-center justify-center rounded-[4px] px-1.5 text-[length:var(--app-fs-9)] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50 sm:min-w-0 sm:text-[length:var(--app-fs-10)] ${
                                isRecording
                                  ? "bg-(--app-hover) text-(--app-text) ring-1 ring-(--app-meta)/50"
                                  : chord
                                    ? "text-(--app-text) hover:bg-(--app-hover)"
                                    : "text-(--app-meta) hover:bg-(--app-hover) hover:text-(--app-text)"
                              }`}
                            >
                              {isRecording ? (
                                <span className="flex items-center gap-1.5">
                                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-(--app-text)" />
                                  Press keys
                                </span>
                              ) : chord ? (
                                <>
                                  <ShortcutKeys shortcut={formatShortcut(chord)} />
                                  <Pencil
                                    size={10}
                                    aria-hidden="true"
                                    className="ml-1 shrink-0 text-(--app-meta) opacity-0 transition-opacity group-hover/shortcut:opacity-100 group-focus-within/shortcut:opacity-100"
                                  />
                                </>
                              ) : (
                                "Add shortcut"
                              )}
                            </button>
                            {chord ? (
                              <button
                                type="button"
                                aria-label={`Clear shortcut for ${def.label}`}
                                onClick={() => clear(def.id)}
                                className="flex h-6 w-6 items-center justify-center rounded-[5px] text-(--app-muted) transition-colors hover:bg-(--app-down)/10 hover:text-(--app-down) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50"
                              >
                                <X size={12} />
                              </button>
                            ) : null}
                            {hasCustomBinding ? (
                              <button
                                type="button"
                                aria-label={`Reset shortcut for ${def.label}`}
                                title="Reset to default"
                                onClick={() => {
                                  setRecording(null);
                                  setConflict(null);
                                  resetCommandShortcut(def.id);
                                }}
                                className="flex h-6 w-6 items-center justify-center rounded-[5px] text-(--app-muted) transition-colors hover:bg-(--app-hover) hover:text-(--app-text) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50"
                              >
                                <RotateCcw size={11} />
                              </button>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </section>
                ))}
              </div>
            )}
          </div>

        </div>
      </div>
    </div>
  );
}
