/**
 * Chord utilities shared by the command registry (`lib/commands.ts`) and its
 * global binding store (`lib/shortcut-bindings.ts`).
 *
 * This module knows nothing about individual commands: it parses a keystroke,
 * compares chords, and answers "is this keystroke being typed?".
 */

export type ShortcutChord = {
  key: string;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  meta?: boolean;
};

const MOD_KEYS = new Set(["Control", "Shift", "Alt", "Meta"]);

/** Lowercase `KeyboardEvent.key`; a space becomes `"space"` so it reads in settings. */
export function normalizeKey(key: string): string {
  if (key === " ") return "space";
  return key.toLowerCase();
}

/** Capture a chord from a keydown. Modifier-only presses return null. */
export function chordFromEvent(e: KeyboardEvent): ShortcutChord | null {
  if (MOD_KEYS.has(e.key)) return null;
  return {
    key: normalizeKey(e.key),
    // Ctrl and Cmd are the same modifier for bindings — one saved chord works on
    // every platform the shell runs on.
    ctrl: e.ctrlKey || e.metaKey,
    alt: e.altKey,
    shift: e.shiftKey,
    meta: false,
  };
}

export function chordsEqual(
  a: ShortcutChord | null | undefined,
  b: ShortcutChord | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.key === b.key &&
    Boolean(a.ctrl) === Boolean(b.ctrl) &&
    Boolean(a.alt) === Boolean(b.alt) &&
    Boolean(a.shift) === Boolean(b.shift)
  );
}

/** Does this keydown produce exactly `chord`? A null chord never matches. */
export function eventMatchesShortcut(
  e: KeyboardEvent,
  chord: ShortcutChord | null | undefined,
): boolean {
  if (!chord) return false;
  const key = normalizeKey(e.key);
  const wantCtrl = Boolean(chord.ctrl);
  const haveCtrl = e.ctrlKey || e.metaKey;
  return (
    key === chord.key &&
    haveCtrl === wantCtrl &&
    e.altKey === Boolean(chord.alt) &&
    e.shiftKey === Boolean(chord.shift)
  );
}

const KEY_LABELS: Record<string, string> = {
  escape: "Esc",
  space: "Space",
  arrowleft: "Left",
  arrowright: "Right",
  arrowup: "Up",
  arrowdown: "Down",
};

export function formatShortcut(chord: ShortcutChord | null | undefined): string {
  if (!chord) return "None";
  const parts: string[] = [];
  if (chord.ctrl) parts.push("Ctrl");
  if (chord.alt) parts.push("Alt");
  if (chord.shift) parts.push("Shift");
  const keyLabel =
    KEY_LABELS[chord.key] ??
    (chord.key.length === 1
      ? chord.key.toUpperCase()
      : chord.key.charAt(0).toUpperCase() + chord.key.slice(1));
  parts.push(keyLabel);
  return parts.join(" + ");
}

/**
 * Whether a keystroke is being TYPED somewhere. Same three spellings of "text
 * field" the chart keymap recognises — a form control, a contenteditable, and
 * the EditContext `role="textbox"` editor (Monaco-style, no textarea at all) —
 * plus an ancestor, because editors focus an inner element.
 *
 * A single-key shortcut must never fire through this: while typing, letters are
 * text, not commands.
 */
export function isEditableEventTarget(event: Pick<KeyboardEvent, "target">): boolean {
  const target = event.target as
    | (Partial<HTMLElement> & { closest?: (selector: string) => Element | null })
    | null;
  if (!target || typeof target !== "object") return false;
  const tag = (target.tagName ?? "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  if (target.isContentEditable === true) return true;
  try {
    return Boolean(
      target.closest?.(
        "input, textarea, select, [role='textbox'], [contenteditable='true']",
      ),
    );
  } catch {
    return false;
  }
}
