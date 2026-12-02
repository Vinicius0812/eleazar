import { useEffect, useRef, type ReactNode } from "react";
import { MoreHorizontal } from "lucide-react";

/**
 * Secondary actions of a screen behind one "Mais" button, so each state shows a single main action.
 * Choosing an item, pressing Escape or clicking elsewhere closes it.
 */
export function MoreMenu({ children, label = "Mais ações" }: { children: ReactNode; label?: string }) {
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    function close(event: Event) {
      const element = menu.current;
      if (!element?.open) return;
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !element.contains(event.target as Node)) element.open = false;
    }
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", close); };
  }, []);
  return (
    <details className="more-menu" ref={menu}>
      <summary aria-label={label} title={label}><MoreHorizontal size={16} aria-hidden="true" /> Mais</summary>
      <div className="more-menu-items" onClick={(event) => { if ((event.target as Element).closest("button, a") && menu.current) menu.current.open = false; }}>
        {children}
      </div>
    </details>
  );
}
