import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown } from 'lucide-react';
import { translateInterfaceText } from '../i18n';

export type SelectOption<T> = {
  value: T;
  label: string;
  description?: string;
  disabled?: boolean;
  translate?: 'no';
};

export type SelectProps<T> = {
  value: T;
  options: ReadonlyArray<SelectOption<T>>;
  onChange: (value: T) => void;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  disabled?: boolean;
  busy?: boolean;
  placeholder?: string;
  emptyLabel?: string;
  id?: string;
  className?: string;
};

const GAP = 4;
const EDGE = 8;
const MAX_HEIGHT = 280;
const TYPEAHEAD_MS = 500;

type Rect = { top: number; bottom: number; left: number; right: number; width: number };

/** Fixed coordinates for a popover of `size` under `anchor`, flipped above when it fits better and kept 8px inside the viewport. */
export function anchoredPopoverPosition(
  anchor: Rect,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  align: 'start' | 'end' = 'start',
): { top: number; left: number } {
  const below = viewport.height - anchor.bottom - GAP - EDGE;
  const above = anchor.top - GAP - EDGE;
  const top =
    size.height > below && above > below
      ? Math.max(EDGE, anchor.top - GAP - size.height)
      : Math.max(EDGE, Math.min(anchor.bottom + GAP, viewport.height - EDGE - size.height));
  const wanted = align === 'end' ? anchor.right - size.width : anchor.left;
  const left = Math.max(EDGE, Math.min(wanted, viewport.width - size.width - EDGE));
  return { top, left };
}

/** Resolves a portal host inside an open top-layer `<dialog>` when present, otherwise `document.body`. */
export function portalTarget(anchor?: Element | null): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const modal = anchor?.closest?.<HTMLElement>('dialog[open]');
  if (modal) return modal;
  return document.body ?? null;
}

export function inPortal(node: ReactNode, anchor?: Element | null): ReactNode {
  const target = portalTarget(anchor);
  return target ? createPortal(node, target) : node;
}

/** APG select-only combobox: focus stays on the trigger, the open listbox is tracked by aria-activedescendant. */
export function Select<T>({
  value,
  options,
  onChange,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  disabled,
  busy,
  placeholder,
  emptyLabel,
  id,
  className,
}: SelectProps<T>) {
  const generatedId = useId();
  const baseId = (id ?? generatedId).replace(/[^\w-]/g, '');
  const listboxId = `${baseId}-listbox`;
  const optionId = (index: number) => `${baseId}-option-${index}`;
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [position, setPosition] = useState<{ top: number; left: number; minWidth: number } | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const listbox = useRef<HTMLDivElement | null>(null);
  const typeahead = useRef({ text: '', at: 0 });

  const selectedIndex = options.findIndex((option) => Object.is(option.value, value));
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const enabled = (index: number) => !!options[index] && !options[index]!.disabled;
  const firstEnabled = () => options.findIndex((_, index) => enabled(index));
  const lastEnabled = () => {
    for (let index = options.length - 1; index >= 0; index--) if (enabled(index)) return index;
    return -1;
  };
  /** The enabled index nearest `target` in `step` direction, without wrapping; `fallback` when none. */
  const seek = (target: number, step: 1 | -1, fallback: number) => {
    const start = Math.max(0, Math.min(options.length - 1, target));
    for (let index = start; index >= 0 && index < options.length; index += step) if (enabled(index)) return index;
    return fallback;
  };

  const show = (index: number) => {
    setActiveIndex(index);
    setPosition(null);
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    setPosition(null);
  };
  const commit = (index: number) => {
    const option = options[index];
    close();
    if (option && enabled(index) && !Object.is(option.value, value)) onChange(option.value);
  };

  useLayoutEffect(() => {
    if (!open) return;
    const anchor = trigger.current?.getBoundingClientRect?.();
    const list = listbox.current?.getBoundingClientRect?.();
    if (!anchor || !list || typeof window === 'undefined') return;
    const width = Math.max(list.width, anchor.width);
    const height = Math.min(list.height, MAX_HEIGHT);
    setPosition({
      ...anchoredPopoverPosition(anchor, { width, height }, { width: window.innerWidth, height: window.innerHeight }),
      minWidth: anchor.width,
    });
  }, [open]);

  useLayoutEffect(() => {
    if (!open || activeIndex < 0) return;
    listbox.current?.querySelector?.(`[id="${optionId(activeIndex)}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeIndex]);

  useEffect(() => {
    if (disabled && open) close();
  }, [disabled, open]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      const target = event.target as Node | null;
      if (target && (trigger.current?.contains(target) || listbox.current?.contains(target))) return;
      close();
    };
    const resize = () => close();
    document.addEventListener('mousedown', outside, true);
    document.addEventListener('scroll', outside, true);
    window.addEventListener('resize', resize);
    return () => {
      document.removeEventListener('mousedown', outside, true);
      document.removeEventListener('scroll', outside, true);
      window.removeEventListener('resize', resize);
    };
  }, [open]);

  const typeTo = (key: string) => {
    const now = Date.now();
    const buffer = now - typeahead.current.at > TYPEAHEAD_MS ? key : typeahead.current.text + key;
    typeahead.current = { text: buffer, at: now };
    const needle = buffer.toLocaleLowerCase();
    const start = open ? activeIndex : selectedIndex;
    // A repeated single letter cycles through the matches after the current one.
    const offset = buffer.length === 1 ? 1 : 0;
    for (let step = 0; step < options.length; step++) {
      const index = (Math.max(start, -1) + offset + step + options.length) % options.length;
      const option = options[index]!;
      const label = option.translate === 'no' ? option.label : translateInterfaceText(option.label);
      if (enabled(index) && label.toLocaleLowerCase().startsWith(needle)) return index;
    }
    return -1;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const { key } = event;
    const printable = key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (!open) {
      if (key === 'Enter' || key === ' ' || key === 'ArrowDown' || key === 'ArrowUp') {
        event.preventDefault();
        show(enabled(selectedIndex) ? selectedIndex : firstEnabled());
      } else if (key === 'Home') {
        event.preventDefault();
        show(firstEnabled());
      } else if (key === 'End') {
        event.preventDefault();
        show(lastEnabled());
      } else if (printable) {
        event.preventDefault();
        const match = typeTo(key);
        if (match >= 0 && !Object.is(options[match]!.value, value)) onChange(options[match]!.value);
      }
      return;
    }
    if (key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if ((key === 'ArrowUp' && event.altKey) || key === 'Enter' || key === ' ') {
      event.preventDefault();
      commit(activeIndex);
    } else if (key === 'Tab') {
      commit(activeIndex);
    } else if (key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex(seek(activeIndex + 1, 1, activeIndex));
    } else if (key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex(activeIndex < 0 ? lastEnabled() : seek(activeIndex - 1, -1, activeIndex));
    } else if (key === 'Home') {
      event.preventDefault();
      setActiveIndex(firstEnabled());
    } else if (key === 'End') {
      event.preventDefault();
      setActiveIndex(lastEnabled());
    } else if (key === 'PageDown') {
      event.preventDefault();
      setActiveIndex(seek(activeIndex + 10, -1, seek(activeIndex + 10, 1, activeIndex)));
    } else if (key === 'PageUp') {
      event.preventDefault();
      setActiveIndex(seek(activeIndex - 10, 1, seek(activeIndex - 10, -1, activeIndex)));
    } else if (printable) {
      event.preventDefault();
      const match = typeTo(key);
      if (match >= 0) setActiveIndex(match);
    }
  };

  const activeId = open && activeIndex >= 0 && options[activeIndex] ? optionId(activeIndex) : undefined;
  const popoverStyle: CSSProperties = position
    ? { position: 'fixed', top: position.top, left: position.left, minWidth: position.minWidth, maxHeight: MAX_HEIGHT }
    : { position: 'fixed', top: 0, left: 0, maxHeight: MAX_HEIGHT, visibility: 'hidden' };

  const popover = open ? (
    <div
      ref={listbox}
      id={listboxId}
      role="listbox"
      className="ui-select-popover"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabel ? undefined : ariaLabelledBy}
      style={popoverStyle}
      // Keep DOM focus on the trigger while pointing at options or the scrollbar.
      onMouseDown={(event) => event.preventDefault()}
    >
      {options.length === 0 ? (
        <div role="option" className="ui-select-option empty" aria-selected={false} aria-disabled="true">
          {emptyLabel ?? '暂无可选项'}
        </div>
      ) : (
        options.map((option, index) => (
          <div
            key={`${index}-${String(option.value)}`}
            id={optionId(index)}
            role="option"
            className={`ui-select-option${index === activeIndex ? ' active' : ''}`}
            data-active={index === activeIndex ? 'true' : undefined}
            aria-selected={index === selectedIndex}
            aria-disabled={option.disabled || undefined}
            title={option.description}
            onMouseEnter={() => enabled(index) && setActiveIndex(index)}
            onClick={() => {
              if (!enabled(index)) return;
              commit(index);
              trigger.current?.focus();
            }}
          >
            <span className="ui-select-option-label" translate={option.translate}>
              {option.label}
            </span>
            {option.description ? <span className="ui-select-option-description">{option.description}</span> : null}
          </div>
        ))
      )}
    </div>
  ) : null;

  return (
    <>
      <button
        ref={trigger}
        id={id}
        type="button"
        role="combobox"
        className={className ? `ui-select-trigger ${className}` : 'ui-select-trigger'}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={activeId}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-busy={busy || undefined}
        disabled={disabled}
        data-value={String(value)}
        onClick={() => (open ? close() : show(enabled(selectedIndex) ? selectedIndex : firstEnabled()))}
        onKeyDown={onKeyDown}
        // Space activates a button on keyup; the keydown handler already acted on it.
        onKeyUp={(event) => event.key === ' ' && event.preventDefault()}
        onBlur={close}
      >
        <span className="ui-select-value" translate={selected?.translate}>
          {selected?.label ?? placeholder ?? ''}
        </span>
        <ChevronDown size={14} className="ui-select-chevron" aria-hidden="true" />
      </button>
      {popover ? inPortal(popover, trigger.current) : null}
    </>
  );
}
