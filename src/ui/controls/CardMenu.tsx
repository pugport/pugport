import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import { MoreHorizontal } from 'lucide-react';
import { anchoredPopoverPosition, inPortal } from './Select';

export type CardMenuAction = {
  id: string;
  label: string;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  /** Shown as a tooltip; say why a disabled action is unavailable. */
  title?: string;
  onSelect: () => void;
};
export type CardMenuItem = CardMenuAction | 'separator';

export type CardMenuProps = {
  /** Accessible name of the trigger, for example 更多操作 or "{name} 的更多操作". */
  label: string;
  /** Set when `label` was built with `withNames(...)` containing a user-chosen name. */
  hasNames?: boolean;
  items: ReadonlyArray<CardMenuItem>;
  disabled?: boolean;
  className?: string;
};

// Cards such as EvenCards and QuotaZoom zoom on click; nothing done in this menu may reach them.
const isolate = (event: SyntheticEvent) => event.stopPropagation();

/** The ⋯ action menu in a card's top-right corner. */
export function CardMenu({ label, hasNames, items, disabled, className }: CardMenuProps) {
  const menuId = `${useId().replace(/[^\w-]/g, '')}-card-menu`;
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const root = useRef<HTMLSpanElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const menu = useRef<HTMLDivElement | null>(null);
  const focusedOnOpen = useRef(false);

  const close = (refocus: boolean) => {
    setOpen(false);
    setPosition(null);
    focusedOnOpen.current = false;
    if (refocus) trigger.current?.focus();
  };
  const activate = (item: CardMenuAction) => {
    if (item.disabled) return;
    close(true);
    item.onSelect();
  };
  const enabledItems = () => [
    ...(menu.current?.querySelectorAll?.<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? []),
  ];

  useEffect(() => {
    if (disabled && open) close(false);
  }, [disabled, open]);

  useLayoutEffect(() => {
    if (!open) return;
    const anchor = trigger.current?.getBoundingClientRect?.();
    const size = menu.current?.getBoundingClientRect?.();
    if (!anchor || !size || typeof window === 'undefined') {
      setPosition({ top: 0, left: 0 });
      return;
    }
    setPosition(
      anchoredPopoverPosition(
        anchor,
        { width: size.width, height: size.height },
        { width: window.innerWidth, height: window.innerHeight },
        'end',
      ),
    );
  }, [open]);

  // Focus the first enabled item only after the popover is positioned and visible (hidden elements ignore focus()).
  useLayoutEffect(() => {
    if (!open || !position || focusedOnOpen.current) return;
    focusedOnOpen.current = true;
    enabledItems()[0]?.focus();
  }, [open, position]);

  useEffect(() => {
    if (!open) return;
    const inside = (target: EventTarget | null) =>
      target instanceof Node && (root.current?.contains(target) || menu.current?.contains(target));
    const outside = (event: Event) => {
      if (inside(event.target)) return;
      close(false);
      // The click that ends this press must not open the card that hosts the menu.
      const host = root.current;
      const card = host?.closest?.('.quota-card');
      const swallow = (click: Event) => {
        if (
          click.target instanceof Node &&
          ((host && click.target.contains(host)) || (card && card.contains(click.target)))
        ) {
          click.stopPropagation();
          click.preventDefault();
        }
      };
      document.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => document.removeEventListener('click', swallow, true), 1000);
    };
    const onScroll = (event: Event) => {
      if (inside(event.target)) return;
      if (
        event.target === document ||
        (event.target instanceof Node && !!root.current && event.target.contains(root.current))
      )
        close(false);
    };
    const dismiss = () => close(false);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('blur', dismiss);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('blur', dismiss);
    };
  }, [open]);

  if (!items.some((item) => item !== 'separator')) return null;

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
    } else if (event.key === 'Tab') {
      // Native Tab order resumes from the trigger once the menu is gone.
      close(true);
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const buttons = enabledItems();
      if (!buttons.length) return;
      const index = buttons.indexOf(document.activeElement as HTMLElement);
      const next =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? buttons.length - 1
            : event.key === 'ArrowDown'
              ? (index + 1) % buttons.length
              : (index - 1 + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }
  };

  const style: CSSProperties = position
    ? { position: 'fixed', top: position.top, left: position.left }
    : { position: 'fixed', top: 0, left: 0, visibility: 'hidden' };

  const popover = open ? (
    <div
      ref={menu}
      id={menuId}
      role="menu"
      aria-label={label}
      data-names={hasNames ? '' : undefined}
      className="context-menu card-menu-popover"
      style={style}
      onClick={isolate}
      onMouseDown={isolate}
      onPointerDown={isolate}
      onKeyDown={onMenuKeyDown}
    >
      {items.map((item, index) =>
        item === 'separator' ? (
          <hr key={`separator-${index}`} role="separator" />
        ) : (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            tabIndex={-1}
            className={item.danger ? 'danger' : undefined}
            disabled={item.disabled}
            aria-disabled={item.disabled || undefined}
            title={item.title}
            data-id={item.id}
            onClick={() => activate(item)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              activate(item);
            }}
          >
            {item.icon ? <span className="context-icon">{item.icon}</span> : null}
            <span>{item.label}</span>
          </button>
        ),
      )}
    </div>
  ) : null;

  return (
    <span
      ref={root}
      className={className ? `card-menu ${className}` : 'card-menu'}
      onClick={isolate}
      onMouseDown={isolate}
      onPointerDown={isolate}
      onKeyDown={(event) => {
        // Escape on the closed trigger still belongs to the surrounding sheet or dialog.
        if (open || event.key === 'Enter' || event.key === ' ') event.stopPropagation();
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="icon-button tiny card-menu-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        title={label}
        data-names={hasNames ? '' : undefined}
        disabled={disabled}
        onClick={() => (open ? close(true) : setOpen(true))}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <MoreHorizontal size={15} aria-hidden="true" />
      </button>
      {popover ? inPortal(popover, trigger.current) : null}
    </span>
  );
}
