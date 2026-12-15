import { useEffect, useRef, useState } from "react";

export function usePanelPreference<T extends string | number | boolean>(key: string, initial: T, valid: (value: unknown) => boolean) {
  const [value, setValue] = useState<T>(() => {
    try {
      const stored: unknown = JSON.parse(window.localStorage.getItem(key) ?? "null");
      if (valid(stored)) return stored as T;
    } catch { /* storage may be disabled */ }
    return initial;
  });
  useEffect(() => {
    try { window.localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage may be disabled */ }
  }, [key, value]);
  return [value, setValue] as const;
}

export const workspaceWidths = {
  navigation: { min: 176, max: 320, initial: 228 },
  conversations: { min: 176, max: 332, initial: 228 },
  context: { min: 248, max: 408, initial: 290 },
};

export function usePanelWidth(panel: keyof typeof workspaceWidths) {
  const { min, max, initial } = workspaceWidths[panel];
  const [width, setWidth] = usePanelPreference(`eleazar.workspaceWidth.${panel}`, initial,
    (value) => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max);
  return { width, min, max, onResize: (value: number) => setWidth(Math.min(max, Math.max(min, Math.round(value)))) };
}

export function WorkspaceSplitter({ label, controls, width, min, max, onResize, edge = "right", className = "" }: {
  label: string;
  controls: string;
  width: number;
  min: number;
  max: number;
  onResize(value: number): void;
  edge?: "left" | "right";
  className?: string;
}) {
  const drag = useRef<{ pointer: number; x: number; width: number } | null>(null);
  const direction = edge === "right" ? 1 : -1;
  return <div className={`workspace-splitter ${className}`} role="separator" tabIndex={0} aria-label={label}
    aria-controls={controls} aria-orientation="vertical" aria-valuemin={min} aria-valuemax={max} aria-valuenow={width}
    aria-valuetext={`${width} pixels`} title={`${label} · arraste ou use as setas`}
    onPointerDown={(event) => {
      if (event.button !== 0 || drag.current) return;
      drag.current = { pointer: event.pointerId, x: event.clientX, width };
      event.currentTarget.focus();
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={(event) => {
      const start = drag.current;
      if (start?.pointer === event.pointerId) onResize(start.width + (event.clientX - start.x) * direction);
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onKeyDown={(event) => {
      const delta = event.shiftKey ? 32 : 8;
      switch (event.key) {
        case "ArrowLeft": onResize(width - delta * direction); break;
        case "ArrowRight": onResize(width + delta * direction); break;
        case "Home": onResize(min); break;
        case "End": onResize(max); break;
        default: return;
      }
      event.preventDefault();
    }} />;
}

export function useCompactPanel(query: string) {
  const [compact, setCompact] = useState(() => window.matchMedia?.(query).matches ?? false);
  useEffect(() => {
    const media = window.matchMedia?.(query);
    const onChange = (event: MediaQueryListEvent) => setCompact(event.matches);
    media?.addEventListener?.("change", onChange);
    return () => media?.removeEventListener?.("change", onChange);
  }, [query]);
  return compact;
}
