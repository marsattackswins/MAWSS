"use client";

import {
  addWorkspace,
  duplicateWorkspace,
  initializeWorkspaceSystem,
  removeWorkspace,
  renameWorkspace,
  switchWorkspace,
  useWorkspaceDocument,
} from "@/lib/workspaces";
import { useAppStore } from "@/lib/store";
import { Copy, Pencil, Plus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export function WorkspaceSwitcher() {
  const document = useWorkspaceDocument();
  const [menuWorkspaceId, setMenuWorkspaceId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const init = () => initializeWorkspaceSystem();
    if (useAppStore.persist.hasHydrated()) {
      init();
      return;
    }
    return useAppStore.persist.onFinishHydration(init);
  }, []);

  useEffect(() => {
    if (!menuWorkspaceId) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || !rootRef.current?.contains(target)) setMenuWorkspaceId(null);
    };
    globalThis.document.addEventListener("pointerdown", dismiss);
    return () => globalThis.document.removeEventListener("pointerdown", dismiss);
  }, [menuWorkspaceId]);

  const menuWorkspace = document.items.find((item) => item.id === menuWorkspaceId);

  return (
    <div ref={rootRef} className="relative z-[3] flex shrink-0 items-center gap-0.5" data-workspace-switcher>
      {document.items.map((item, index) => (
        <button
          key={item.id}
          type="button"
          title={item.name}
          aria-label={`${item.name}, workspace ${index + 1}`}
          aria-pressed={item.id === document.activeId}
          onClick={() => {
            switchWorkspace(item.id);
            setMenuWorkspaceId(null);
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            setMenuWorkspaceId(item.id);
          }}
          className={`flex h-[26px] min-w-[22px] items-center justify-center rounded-[4px] px-1.5 text-[length:var(--app-fs-11)] font-semibold transition-colors ${
            item.id === document.activeId
              ? "bg-(--app-hover) text-(--app-text)"
              : "text-(--app-muted) hover:bg-(--app-hover) hover:text-(--app-text)"
          }`}
        >
          {index + 1}
        </button>
      ))}
      <button
        type="button"
        title="Add workspace"
        aria-label="Add workspace"
        onClick={() => {
          addWorkspace();
          setMenuWorkspaceId(null);
        }}
        className="flex h-[26px] w-[22px] items-center justify-center rounded-[4px] text-(--app-muted) hover:bg-(--app-hover) hover:text-(--app-text)"
      >
        <Plus size={13} />
      </button>
      {menuWorkspace ? (
        <div className="menu absolute left-0 top-full mt-1 min-w-[190px]" data-dropdown-open>
          <div className="menu-row border-b border-(--app-border) text-[length:var(--app-fs-11)] text-(--app-muted)">
            {menuWorkspace.name}
          </div>
          <button
            type="button"
            className="menu-row w-full"
            onClick={() => {
              const name = window.prompt("Rename workspace", menuWorkspace.name);
              if (name) renameWorkspace(menuWorkspace.id, name);
              setMenuWorkspaceId(null);
            }}
          >
            <Pencil size={13} /> Rename
          </button>
          <button
            type="button"
            className="menu-row w-full"
            onClick={() => {
              duplicateWorkspace(menuWorkspace.id);
              setMenuWorkspaceId(null);
            }}
          >
            <Copy size={13} /> Duplicate
          </button>
          <button
            type="button"
            disabled={document.items.length <= 1}
            className="menu-row w-full disabled:cursor-not-allowed disabled:opacity-40"
            onClick={() => {
              removeWorkspace(menuWorkspace.id);
              setMenuWorkspaceId(null);
            }}
          >
            <Trash2 size={13} /> Delete
          </button>
        </div>
      ) : null}
    </div>
  );
}
