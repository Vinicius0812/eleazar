import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Search } from "lucide-react";

import "./select.css";

export interface SelectOption<V extends string = string> {
  value: V;
  label: string;
  description?: string | undefined;
  icon?: ReactNode | undefined;
  disabled?: boolean | undefined;
  /** Consecutive options with the same group are shown under one heading. */
  group?: string | undefined;
}

export interface SelectProps<V extends string = string> {
  options: readonly SelectOption<V>[];
  /** Controlled value. Leave out and use `defaultValue` for an uncontrolled field. */
  value?: V | undefined;
  defaultValue?: V | undefined;
  onChange?(value: V): void;
  placeholder?: string | undefined;
  disabled?: boolean | undefined;
  /** Renders a hidden input so the value reaches `FormData`, as a native select would. */
  name?: string | undefined;
  id?: string | undefined;
  title?: string | undefined;
  className?: string | undefined;
  "aria-label"?: string | undefined;
  "aria-labelledby"?: string | undefined;
  "aria-describedby"?: string | undefined;
  /** Adds a filter field at the top of the list. */
  searchable?: boolean | undefined;
  searchLabel?: string | undefined;
  searchPlaceholder?: string | undefined;
  emptyText?: string | undefined;
  size?: "default" | "compact" | undefined;
  /** "chip" draws a rounded pill trigger, for toolbars and composers. */
  variant?: "field" | "chip" | undefined;
  /** Custom trigger content; the chevron is still added after it. */
  renderTrigger?(selected: SelectOption<V> | undefined): ReactNode;
}

const typeAheadDelay = 600;
const normalize = (text: string) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLocaleLowerCase();

/**
 * A select-only combobox (WAI-ARIA APG): the trigger keeps focus and points at the active option
 * with aria-activedescendant; the list opens in a popover placed against the trigger.
 */
export function Select<V extends string = string>(props: SelectProps<V>) {
  const { options, value, defaultValue, onChange, placeholder = "Selecione…", disabled = false, name, id, title, className,
    searchable = false, searchLabel = "Filtrar opções", searchPlaceholder = "Buscar…", emptyText = "Nada encontrado.", size = "default", variant = "field", renderTrigger } = props;
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const optionId = (index: number) => `${baseId}-option-${index}`;
  const [inner, setInner] = useState<V | undefined>(() => defaultValue ?? options.find((option) => !option.disabled)?.value);
  const current = value !== undefined ? value : inner;
  const selectedIndex = options.findIndex((option) => option.value === current);
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [query, setQuery] = useState("");
  const [placement, setPlacement] = useState<CSSProperties>({});
  const [listName, setListName] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const typed = useRef({ text: "", at: 0 });

  const visible = useMemo(() => {
    const term = normalize(query.trim());
    return options.map((option, index) => ({ option, index }))
      .filter(({ option }) => !term || normalize(option.label).includes(term) || normalize(option.description ?? "").includes(term));
  }, [options, query]);
  const enabled = visible.filter(({ option }) => !option.disabled).map(({ index }) => index);

  const place = useCallback(() => {
    const anchor = trigger.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const below = viewport.height - rect.bottom - 8;
    const above = rect.top - 8;
    const wanted = Math.min(320, popover.current?.scrollHeight ?? 320);
    const up = below < wanted && above > below;
    const width = popover.current?.offsetWidth ?? rect.width;
    const left = Math.max(8, Math.min(rect.left, viewport.width - width - 8));
    setPlacement({
      left, minWidth: Math.min(rect.width, viewport.width - 16),
      maxHeight: Math.max(120, Math.min(320, (up ? above : below) - 4)),
      ...(up ? { bottom: viewport.height - rect.top + 4 } : { top: rect.bottom + 4 }),
    });
  }, []);

  useLayoutEffect(() => { if (open) place(); }, [open, place, visible.length]);
  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      const target = event.target as Node;
      if (!trigger.current?.contains(target) && !popover.current?.contains(target)) setOpen(false);
    }
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, place]);
  useEffect(() => {
    if (open && active >= 0) document.getElementById(optionId(active))?.scrollIntoView?.({ block: "nearest" });
    // optionId only depends on baseId.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, active]);
  useEffect(() => { if (open && searchable) search.current?.focus(); }, [open, searchable]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);

  function show(start?: number) {
    if (disabled) return;
    setListName(labelText(trigger.current));
    setQuery("");
    setActive(start ?? (selectedIndex >= 0 && !options[selectedIndex]!.disabled ? selectedIndex : options.findIndex((option) => !option.disabled)));
    setOpen(true);
  }
  function close(refocus = true) {
    setOpen(false);
    setQuery("");
    if (refocus) trigger.current?.focus();
  }
  function choose(index: number) {
    const option = options[index];
    if (!option || option.disabled) return;
    if (value === undefined) setInner(option.value);
    if (option.value !== current) onChange?.(option.value);
    close();
  }
  function move(step: number) {
    if (!enabled.length) return;
    const at = enabled.indexOf(active);
    const next = at < 0 ? (step > 0 ? 0 : enabled.length - 1) : Math.max(0, Math.min(enabled.length - 1, at + step));
    setActive(enabled[next]!);
  }
  function typeAhead(char: string) {
    const now = Date.now();
    const repeat = now - typed.current.at < typeAheadDelay;
    typed.current = { text: repeat ? typed.current.text + char : char, at: now };
    const term = normalize(typed.current.text);
    const order = enabled.length ? [...enabled.slice(enabled.indexOf(active) + 1), ...enabled.slice(0, enabled.indexOf(active) + 1)] : [];
    // Typing the same letter again cycles through the options that start with it.
    const cycling = term.length > 1 && [...term].every((letter) => letter === term[0]);
    const match = cycling
      ? order.find((index) => normalize(options[index]!.label).startsWith(term[0]!))
      : [active, ...order].find((index) => index >= 0 && normalize(options[index]!.label).startsWith(term));
    return match;
  }

  function onTriggerKey(event: KeyboardEvent<HTMLButtonElement>) {
    if (disabled) return;
    const { key } = event;
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(key)) {
        event.preventDefault();
        show();
      } else if (key === "Home" || key === "End") {
        event.preventDefault();
        show(key === "Home" ? enabled[0] : enabled.at(-1));
      } else if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        const match = typeAhead(key);
        show(match);
      }
      return;
    }
    onListKey(event);
  }
  function onListKey(event: KeyboardEvent<HTMLElement>, fromSearch = false) {
    const { key } = event;
    if (key === "ArrowDown" || key === "ArrowUp") {
      event.preventDefault();
      if (event.altKey && key === "ArrowUp") { choose(active); return; }
      move(key === "ArrowDown" ? 1 : -1);
    } else if (key === "PageDown" || key === "PageUp") {
      event.preventDefault();
      move(key === "PageDown" ? 10 : -10);
    } else if ((key === "Home" || key === "End") && !fromSearch) {
      event.preventDefault();
      setActive((key === "Home" ? enabled[0] : enabled.at(-1)) ?? -1);
    } else if (key === "Enter" || (key === " " && !fromSearch && Date.now() - typed.current.at >= typeAheadDelay)) {
      event.preventDefault();
      if (active >= 0) choose(active);
    } else if (key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (key === "Tab") {
      close(false);
      if (fromSearch) { event.preventDefault(); trigger.current?.focus(); }
    } else if (!fromSearch && key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      const match = typeAhead(key);
      if (match !== undefined) setActive(match);
    }
    if (key !== " " && key.length !== 1) typed.current.text = "";
  }

  const groups: { group: string | undefined; items: typeof visible }[] = [];
  for (const item of visible) {
    const last = groups.at(-1);
    if (last && last.group === item.option.group) last.items.push(item);
    else groups.push({ group: item.option.group, items: [item] });
  }
  const host = trigger.current?.closest("dialog[open]") ?? (typeof document === "undefined" ? null : document.body);
  const label = selected?.label ?? placeholder;

  return (
    <span className={["select", `is-${variant}`, size === "compact" ? "is-compact" : "", disabled ? "is-disabled" : "", className ?? ""].filter(Boolean).join(" ")}>
      <button ref={trigger} type="button" id={id} role="combobox" className="select-trigger" title={title}
        aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listboxId : undefined}
        aria-activedescendant={open && !searchable && active >= 0 ? optionId(active) : undefined}
        aria-label={props["aria-label"]} aria-labelledby={props["aria-labelledby"]} aria-describedby={props["aria-describedby"]}
        disabled={disabled} data-value={current ?? ""}
        onClick={() => (open ? close() : show())} onKeyDown={onTriggerKey}>
        {renderTrigger ? renderTrigger(selected) : <>
          {selected?.icon && <span className="select-icon" aria-hidden="true">{selected.icon}</span>}
          <span className={`select-value${selected ? "" : " is-placeholder"}`}>{label}</span>
        </>}
        <ChevronDown className="select-chevron" size={size === "compact" ? 14 : 16} aria-hidden="true" />
      </button>
      {name !== undefined && <input type="hidden" name={name} value={current ?? ""} />}
      {open && host && createPortal(
        <div ref={popover} className={`select-popover${size === "compact" ? " is-compact" : ""}`} style={{ position: "fixed", ...placement }}>
          {searchable && <div className="select-search">
            <Search size={14} aria-hidden="true" />
            <input ref={search} type="search" value={query} aria-label={searchLabel} placeholder={searchPlaceholder} autoComplete="off"
              aria-controls={listboxId} aria-activedescendant={active >= 0 && enabled.includes(active) ? optionId(active) : undefined}
              onChange={(event) => {
                setQuery(event.target.value);
                const term = normalize(event.target.value.trim());
                const first = options.findIndex((option) => !option.disabled && (!term || normalize(option.label).includes(term) || normalize(option.description ?? "").includes(term)));
                setActive(first);
              }}
              onKeyDown={(event) => onListKey(event, true)} />
          </div>}
          <div id={listboxId} role="listbox" className="select-list" tabIndex={-1}
            aria-label={props["aria-label"] ?? (props["aria-labelledby"] ? undefined : listName || undefined)}
            aria-labelledby={props["aria-label"] ? undefined : props["aria-labelledby"]}>
            {!visible.length && <div className="select-empty">{emptyText}</div>}
            {groups.map(({ group, items }, groupIndex) => {
              const rendered = items.map(({ option, index }) => (
                <div key={option.value} id={optionId(index)} role="option" data-value={option.value} aria-selected={index === selectedIndex} aria-disabled={option.disabled || undefined}
                  className={`select-option${index === active ? " is-active" : ""}`}
                  onPointerMove={() => { if (!option.disabled && active !== index) setActive(index); }}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => choose(index)}>
                  {option.icon && <span className="select-icon" aria-hidden="true">{option.icon}</span>}
                  <span className="select-option-text">
                    <span>{option.label}</span>
                    {option.description && <small>{option.description}</small>}
                  </span>
                  <Check className="select-check" size={15} aria-hidden="true" />
                </div>
              ));
              return group
                ? <div key={`${group}-${groupIndex}`} role="group" aria-label={group} className="select-group"><div className="select-group-label" aria-hidden="true">{group}</div>{rendered}</div>
                : rendered;
            })}
          </div>
        </div>, host)}
    </span>
  );
}

/** The text of the trigger's wrapping <label>, without the text of the controls inside it. */
function labelText(element: HTMLButtonElement | null): string {
  const label = element?.labels?.[0];
  if (!label) return "";
  const read = (node: Node): string => node.nodeType === Node.TEXT_NODE ? node.textContent ?? ""
    : node instanceof HTMLElement && node.matches("button, input, select, textarea, small, .select") ? ""
    : Array.from(node.childNodes).map(read).join("");
  return read(label).replace(/\s+/g, " ").trim();
}
