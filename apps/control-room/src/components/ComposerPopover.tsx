import { useEffect, useId, useRef, type ReactNode } from "react";

export function ComposerPopover({ label, className, trigger, open, onOpen, children, disabled }: {
  label: string; className?: string; trigger: ReactNode; open: boolean; onOpen(value: boolean): void; children: ReactNode; disabled?: boolean;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Element && event.target.closest(".select-popover")) return;
      if (event.target instanceof Node && !root.current?.contains(event.target)) onOpen(false);
    }
    window.addEventListener("pointerdown", outside);
    return () => window.removeEventListener("pointerdown", outside);
  }, [open, onOpen]);
  return <div className={`composer-popover ${className ?? ""}`} ref={root} onKeyDown={(event) => {
    if (event.key !== "Escape" || !open || event.defaultPrevented) return;
    event.stopPropagation(); event.preventDefault(); onOpen(false); button.current?.focus();
  }}>
    <button ref={button} type="button" className="secondary composer-trigger" aria-label={label} title={label} aria-expanded={open}
      aria-controls={open ? id : undefined} disabled={disabled} onClick={() => onOpen(!open)}>{trigger}</button>
    {open && <div id={id} role="group" aria-label={label} className="composer-popover-panel">{children}</div>}
  </div>;
}
