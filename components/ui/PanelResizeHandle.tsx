"use client";

import { useRef, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";

type ResizeAxis = "horizontal" | "vertical";

export function PanelResizeHandle({
  axis,
  title,
  onResize,
  onResizeEnd,
  onReset,
  children,
  className,
}: {
  /** horizontal changes width; vertical changes height */
  axis: ResizeAxis;
  title: string;
  /** Receives the total pointer delta from the start of the drag. */
  onResize: (delta: number) => void;
  onResizeEnd?: () => void;
  onReset?: () => void;
  children?: ReactNode;
  className?: string;
}) {
  const startRef = useRef<number | null>(null);
  const previousUserSelectRef = useRef("");
  const previousCursorRef = useRef("");

  const end = () => {
    startRef.current = null;
    document.body.style.userSelect = previousUserSelectRef.current;
    document.body.style.cursor = previousCursorRef.current;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    onResizeEnd?.();
  };

  const move = (event: PointerEvent) => {
    if (startRef.current == null) return;
    const current = axis === "horizontal" ? event.clientX : event.clientY;
    onResize(current - startRef.current);
  };

  const start = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    startRef.current = axis === "horizontal" ? event.clientX : event.clientY;
    previousUserSelectRef.current = document.body.style.userSelect;
    previousCursorRef.current = document.body.style.cursor;
    document.body.style.userSelect = "none";
    document.body.style.cursor = axis === "horizontal" ? "col-resize" : "row-resize";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  };

  return (
    <div
      role="separator"
      aria-orientation={axis === "horizontal" ? "vertical" : "horizontal"}
      title={title}
      className={`${axis === "horizontal"
        ? "absolute top-0 -left-1 z-10 h-full w-2 cursor-col-resize touch-none"
        : "relative z-10 h-1.5 shrink-0 cursor-row-resize touch-none"} ${className ?? ""}`}
      onPointerDown={start}
      onDoubleClick={onReset}
    >
      {children}
    </div>
  );
}
