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
      className="rounded-[4px] border border-(--app-border) bg-(--app-hover) px-2 py-1 font-mono text-[10px] font-medium text-(--app-text)"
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
  const [searchOpen, setSearchOpen] = useState(false);
  const [categoryMenuOpen, setCategoryMenuOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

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
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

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

  const closeSearch = () => {
    setSearchOpen(false);
    setQuery("");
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
    if (searchOpen) closeSearch();
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onClick={(event) => {
        const target = event.target instanceof Element ? event.target : null;
        if (categoryMenuOpen && !target?.closest("[data-category-menu]")) {
          updateCategoryMenu(false);
        }
        if (
          !searchOpen ||
          !target ||
          target.closest("[data-command-search-control]")
        ) {
          return;
        }
        closeSearch();
      }}
    >
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="shrink-0 border-b border-(--app-border) px-3 py-2 md:px-5">
            <div className="flex flex-wrap items-center gap-x-1 gap-y-2">
              <h1
                id="command-center-title"
                className="mr-1 shrink-0 text-[14px] font-semibold text-(--app-text)"
              >
                Command center
              </h1>
              <button
                type="button"
                aria-label={searchOpen ? "Close command search" : "Open command search"}
                aria-expanded={searchOpen}
                aria-controls={searchOpen ? "command-center-search" : undefined}
                data-command-search-control
                onClick={() => {
                  if (searchOpen) {
                    closeSearch();
                  } else {
                    setSearchOpen(true);
                  }
                }}
                className="order-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-[5px] text-(--app-meta) transition-colors hover:bg-(--app-hover) hover:text-(--app-text) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50 sm:order-none"
              >
                <Search size={14} />
              </button>
              {searchOpen ? (
                <input
                  ref={searchInputRef}
                  id="command-center-search"
                  type="search"
                  aria-label="Search commands and shortcuts"
                  data-command-search-control
                  className="command-center-search-input order-2 h-8 w-[150px] shrink-0 rounded-[6px] border border-(--app-border) bg-(--app-bg) px-2.5 text-[11px] text-(--app-text) outline-none transition-colors placeholder:text-(--app-meta) sm:order-none sm:w-[170px]"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    if (event.target.value) setActiveCategory(null);
                    setConflict(null);
                  }}
                  placeholder="Search…"
                />
              ) : null}
              <nav
                aria-label="Command categories"
                className={`command-center-inline-categories flex shrink-0 gap-0 ${
                  searchOpen
                    ? "order-4 basis-full sm:order-4 sm:basis-full"
                    : "order-3 sm:order-none"
                }`}
              >
                <button
                  type="button"
                  aria-pressed={activeCategory === null}
                  onClick={() => chooseCategory(null)}
                  className={`h-7 shrink-0 rounded-[5px] px-2 text-[10px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50 ${
                    activeCategory === null
                      ? "bg-(--app-hover) font-medium text-(--app-text)"
                      : "text-(--app-meta) hover:bg-(--app-hover) hover:text-(--app-text)"
                  }`}
                >
                  All
                </button>
                {groups.map(({ category }) => (
                  <button
                    key={category}
                    type="button"
                    aria-pressed={activeCategory === category}
                    onClick={() => chooseCategory(category)}
                    className={`h-7 shrink-0 rounded-[5px] px-2 text-[10px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50 ${
                      activeCategory === category
                        ? "bg-(--app-hover) font-medium text-(--app-text)"
                        : "text-(--app-meta) hover:bg-(--app-hover) hover:text-(--app-text)"
                    }`}
                  >
                    {category}
                  </button>
                ))}
              </nav>
              <div
                data-category-menu
                data-command-search-control={searchOpen ? "" : undefined}
                className="command-center-compact-categories order-3 shrink-0 sm:order-none"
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
                      className="command-center-category-trigger flex h-7 w-[132px] items-center justify-between gap-2 rounded-[5px] border border-(--app-border) bg-(--app-hover) px-2 text-[10px] text-(--app-text) transition-colors hover:bg-(--app-elevated) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50"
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
                      data-command-search-control={searchOpen ? "" : undefined}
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
                          className={`command-center-category-item flex h-7 w-full items-center rounded-[5px] px-2.5 text-left text-[11px] outline-none transition-colors focus:bg-(--app-hover) focus:text-(--app-text) ${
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
                            className={`command-center-category-item flex h-7 w-full items-center rounded-[5px] px-2.5 text-left text-[11px] outline-none transition-colors focus:bg-(--app-hover) focus:text-(--app-text) ${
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
              <div
                className={`ml-auto inline-flex shrink-0 items-center gap-1 ${
                  searchOpen ? "order-3 sm:order-3" : "order-4 sm:order-none"
                }`}
              >
                <button
                  type="button"
                  aria-label="Reset shortcuts"
                  onClick={resetAll}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] text-(--app-meta) transition-colors hover:bg-(--app-hover) hover:text-(--app-text) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50"
                >
                  <RotateCcw size={13} />
                </button>
                <button
                  type="button"
                  aria-label="Close command center"
                  onClick={onClose}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] text-(--app-muted) transition-colors hover:bg-(--app-hover) hover:text-(--app-text) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50"
                >
                  <X size={15} />
                </button>
              </div>
            </div>
            {conflict ? (
              <p
                role="alert"
                className="mt-3 rounded-[6px] border border-(--app-down)/30 bg-(--app-down)/10 px-3 py-2 text-[11px] text-(--app-text)"
              >
                {conflict} <span className="text-(--app-meta)">Press Esc to cancel recording.</span>
              </p>
            ) : null}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-2 md:px-6">
            {visibleGroups.length === 0 ? (
              <div className="flex min-h-[220px] flex-col items-center justify-center text-center">
                <Search size={20} className="mb-3 text-(--app-muted)" aria-hidden="true" />
                <p className="text-[13px] font-medium text-(--app-text)">No matching commands</p>
                <p className="mt-1 text-[11px] text-(--app-meta)">
                  Try another action or category.
                </p>
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  className="mt-3 rounded-[5px] px-2 py-1 text-[11px] font-medium text-(--app-text) hover:bg-(--app-hover)"
                >
                  Clear search
                </button>
              </div>
            ) : (
              <div>
                {visibleGroups.map(({ category, defs }, groupIndex) => (
                  <section key={category} aria-label={`${category} commands`}>
                    {defs.map((def, index) => {
                      const chord = shortcuts[def.id];
                      const isRecording = recording === def.id;
                      const hasCustomBinding = !chordsEqual(chord, def.defaultShortcut);
                      const isFirstCommand = groupIndex === 0 && index === 0;
                      return (
                        <div
                          key={def.id}
                          className={`group/shortcut grid min-h-[36px] grid-cols-[58px_minmax(0,1fr)_auto] items-center gap-2 px-1 transition-colors hover:bg-(--app-hover)/55 sm:grid-cols-[90px_minmax(0,1fr)_auto] sm:px-2 ${
                            isFirstCommand ? "" : "border-t border-(--app-border)/60"
                          }`}
                        >
                          <span className="truncate text-[9px] text-(--app-meta) sm:text-[10px]">
                            {category}
                          </span>
                          <button
                            type="button"
                            aria-label={`Run command: ${def.label}`}
                            onClick={() => onRunCommand(def.id)}
                            className="flex min-w-0 items-center rounded-[4px] py-1 text-left text-[11px] text-(--app-text) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50 sm:text-[12px]"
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
                              className={`flex h-6 min-w-[58px] items-center justify-center rounded-[4px] px-1.5 text-[9px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--app-meta)/50 sm:min-w-0 sm:text-[10px] ${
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
