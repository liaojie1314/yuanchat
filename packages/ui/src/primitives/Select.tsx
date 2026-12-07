import { Check, ChevronDown } from "lucide-react";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { cn } from "@yuanchat/shared/utils";
import { Button } from "./Button";

/** 应用内单选框，焦点留在触发按钮，由列表高亮指示下一项。 */
export function Select({
  label,
  value,
  options,
  onChange,
  placeholder,
  disabled = false,
}: {
  label: string;
  value: string;
  options: readonly { value: string; label: string }[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
}) {
  const listId = useId();
  const root = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState<number | null>(null);
  const selected = options.findIndex((option) => option.value === value);
  const active = index === null ? null : Math.min(index, options.length - 1);
  const open = active !== null && active >= 0 && !disabled;
  const activeId = open ? `${listId}-${active}` : undefined;

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setIndex(null);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  useEffect(() => {
    if (activeId !== undefined)
      document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  function choose(optionIndex: number) {
    setIndex(null);
    const next = options[optionIndex].value;
    if (next !== value) onChange(next);
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const { key } = event;
    if (key === "Tab") {
      setIndex(null);
      return;
    }
    if (key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      setIndex(null);
      return;
    }
    if (key === "ArrowDown" || key === "ArrowUp" || key === "Home" || key === "End") {
      const last = options.length - 1;
      event.preventDefault();
      if (key === "Home") setIndex(0);
      else if (key === "End") setIndex(last);
      else if (open) setIndex(Math.max(0, Math.min(last, active + (key === "ArrowDown" ? 1 : -1))));
      else setIndex(selected >= 0 ? selected : key === "ArrowDown" ? 0 : last);
      return;
    }
    if (key === "Enter" || key === " ") {
      event.preventDefault();
      if (open) choose(active);
      else setIndex(Math.max(selected, 0));
      return;
    }
    if (key.length === 1 && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const start = open ? active : selected;
      const needle = key.toLocaleLowerCase();
      for (let offset = 1; offset <= options.length; offset++) {
        const next = (start + offset) % options.length;
        if (!options[next].label.toLocaleLowerCase().startsWith(needle)) continue;
        event.preventDefault();
        setIndex(next);
        break;
      }
    }
  }

  return (
    <div ref={root} className="relative min-w-0">
      <Button
        type="button"
        variant="secondary"
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={activeId}
        disabled={disabled || options.length === 0}
        onClick={() => setIndex(open ? null : Math.max(selected, 0))}
        onBlur={() => setIndex(null)}
        onKeyDown={onKeyDown}
        className="bg-surface text-body-md h-9 w-full justify-between gap-2 px-2 py-0 font-normal"
      >
        <span className="truncate">{options[selected]?.label ?? placeholder}</span>
        <ChevronDown size={14} aria-hidden="true" className="shrink-0" />
      </Button>
      {open && (
        <ul
          id={listId}
          role="listbox"
          aria-label={label}
          className="border-outline-variant bg-surface-container-low text-body-md text-on-surface absolute top-full left-0 z-20 mt-1 max-h-52 w-max max-w-[18rem] min-w-full overflow-y-auto rounded-lg border p-1 shadow-lg"
        >
          {options.map((option, i) => (
            <li
              key={option.value}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={selected === i}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(i)}
              className={cn(
                "hover:bg-surface-container-high flex min-w-0 cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left",
                active === i && "bg-primary-container text-primary-on-container",
                selected === i && "font-medium",
              )}
            >
              <span className="min-w-0 break-words">{option.label}</span>
              {selected === i && <Check size={14} aria-hidden="true" className="shrink-0" />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
