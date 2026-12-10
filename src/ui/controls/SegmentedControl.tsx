import { useRef, type KeyboardEvent, type ReactNode } from 'react';

export type SegmentedOption<T> = {
  value: T;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  translate?: 'no';
};

export type SegmentedControlProps<T> = {
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (value: T) => void;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  disabled?: boolean;
  busy?: boolean;
  showDescription?: boolean;
  className?: string;
};

/** A radiogroup for up to three short, static choices. Arrow keys move focus and select at once. */
export function SegmentedControl<T>({
  value,
  options,
  onChange,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  disabled,
  busy,
  showDescription,
  className,
}: SegmentedControlProps<T>) {
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const enabled = (index: number) => !disabled && !options[index]?.disabled;
  const selectedIndex = options.findIndex((option) => Object.is(option.value, value));
  const tabStop =
    selectedIndex >= 0 && enabled(selectedIndex) ? selectedIndex : options.findIndex((_, index) => enabled(index));
  const activeOption = selectedIndex >= 0 ? options[selectedIndex] : undefined;

  const select = (index: number) => {
    const option = options[index];
    if (!option || !enabled(index)) return;
    buttons.current[index]?.focus();
    if (!Object.is(option.value, value)) onChange(option.value);
  };
  /** The next enabled index from `from` in `step` direction, wrapping; -1 when none is enabled. */
  const seek = (from: number, step: 1 | -1) => {
    for (let moved = 1; moved <= options.length; moved++) {
      const index = (((from + step * moved) % options.length) + options.length) % options.length;
      if (enabled(index)) return index;
    }
    return -1;
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = seek(index, -1);
    else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = seek(index, 1);
    else if (event.key === 'Home') next = seek(-1, 1);
    else if (event.key === 'End') next = seek(options.length, -1);
    else if (event.key === 'Enter' || event.key === ' ') next = index;
    else return;
    event.preventDefault();
    if (next >= 0) select(next);
  };

  return (
    <>
      <div
        className={className ? `segmented-control ${className}` : 'segmented-control'}
        role="radiogroup"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-busy={busy || undefined}
        aria-disabled={disabled || undefined}
      >
        {options.map((option, index) => {
          const selected = index === selectedIndex;
          return (
            <button
              key={String(option.value)}
              ref={(node) => {
                buttons.current[index] = node;
              }}
              type="button"
              role="radio"
              className="segmented-control-option"
              aria-checked={selected}
              aria-disabled={option.disabled || undefined}
              disabled={disabled || option.disabled}
              tabIndex={index === tabStop ? 0 : -1}
              translate={option.translate}
              onClick={() => select(index)}
              onKeyDown={(event) => onKeyDown(event, index)}
            >
              {option.label}
            </button>
          );
        })}
      </div>
      {showDescription && activeOption?.description ? (
        <p className="segmented-control-hint">{activeOption.description}</p>
      ) : null}
    </>
  );
}
