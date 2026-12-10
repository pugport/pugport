import { useEffect, useState, type KeyboardEvent } from 'react';
import { Minus, Plus } from 'lucide-react';
import { translateInterfaceText } from '../i18n';

export type NumberFieldProps = {
  value: number;
  min: number;
  max: number;
  step?: number;
  onCommit: (value: number) => void;
  /** Called with the raw draft when it is not a whole number in range; without it the draft is clamped or reverted. */
  onInvalid?: (raw: string) => void;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  unit?: string;
  disabled?: boolean;
  busy?: boolean;
  id?: string;
  className?: string;
};

/** A whole-number spinbutton with −/+ steppers. Typing stays a draft until Enter or blur. */
export function NumberField({
  value,
  min,
  max,
  step = 1,
  onCommit,
  onInvalid,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  unit,
  disabled,
  busy,
  id,
  className,
}: NumberFieldProps) {
  const [draft, setDraft] = useState(() => String(value));
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    if (!editing) setDraft(String(value));
  }, [value, editing]);

  const clamp = (next: number) => Math.min(max, Math.max(min, next));
  const typed = draft.trim() === '' ? Number.NaN : Number(draft.trim());
  // Steps start from what is typed, rounded to an integer so decimal drafts never emit fractional steps.
  const numericValue = editing && Number.isFinite(typed) ? Math.round(typed) : value;

  const commit = (next: number) => {
    setDraft(String(next));
    setEditing(false);
    if (next !== value) onCommit(next);
  };
  const stepBy = (delta: number) => commit(clamp(Math.round(numericValue + delta)));
  const revert = () => {
    setDraft(String(value));
    setEditing(false);
  };
  /** Commits the draft. Returns false when `onInvalid` was told and the draft is kept for correction. */
  const settle = (keepInvalid: boolean) => {
    const raw = draft.trim();
    const parsed = raw === '' ? Number.NaN : Number(raw);
    if (Number.isInteger(parsed) && parsed >= min && parsed <= max) {
      commit(parsed);
      return;
    }
    if (onInvalid) {
      onInvalid(draft);
      if (!keepInvalid) revert();
      return;
    }
    if (Number.isFinite(parsed)) commit(clamp(Math.round(parsed)));
    else revert();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const moves: Record<string, () => void> = {
      ArrowUp: () => stepBy(step),
      ArrowDown: () => stepBy(-step),
      PageUp: () => stepBy(10 * step),
      PageDown: () => stepBy(-10 * step),
      Home: () => commit(min),
      End: () => commit(max),
      Enter: () => settle(true),
    };
    if (event.key === 'Escape') {
      if (editing || draft !== String(value)) {
        event.preventDefault();
        event.stopPropagation();
        revert();
      }
    } else if (moves[event.key]) {
      event.preventDefault();
      moves[event.key]!();
    }
  };

  return (
    <div
      className={className ? `ui-number-field ${className}` : 'ui-number-field'}
      aria-busy={busy || undefined}
      aria-disabled={disabled || undefined}
    >
      <button
        type="button"
        className="ui-number-step"
        tabIndex={-1}
        aria-label="减少"
        disabled={disabled || numericValue <= min}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => stepBy(-step)}
      >
        <Minus size={13} aria-hidden="true" />
      </button>
      <input
        id={id}
        type="text"
        inputMode="numeric"
        role="spinbutton"
        className="ui-number-input"
        autoComplete="off"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-valuenow={Number.isFinite(numericValue) ? numericValue : undefined}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuetext={
          unit && Number.isFinite(numericValue) ? `${numericValue} ${translateInterfaceText(unit)}` : undefined
        }
        disabled={disabled}
        value={draft}
        onChange={(event) => {
          setEditing(true);
          setDraft(event.target.value);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => {
          if (editing) settle(false);
        }}
      />
      {unit ? <span className="ui-number-unit">{unit}</span> : null}
      <button
        type="button"
        className="ui-number-step"
        tabIndex={-1}
        aria-label="增加"
        disabled={disabled || numericValue >= max}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => stepBy(step)}
      >
        <Plus size={13} aria-hidden="true" />
      </button>
    </div>
  );
}
