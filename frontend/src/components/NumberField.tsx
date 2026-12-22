import { useId, useState } from 'react';
import styles from './NumberField.module.css';

type Props = {
  label: string;
  unit?: string;
  value: number;
  min: number;
  max: number;
  disabled?: boolean;
  onChange: (value: number) => void;
};

export function NumberField({ label, unit, value, min, max, disabled, onChange }: Props) {
  const id = useId();
  // Holds what is being typed, so that clearing the box does not snap to a number.
  const [draft, setDraft] = useState<string | null>(null);

  const commit = () => {
    const typed = Math.round(Number(draft));
    if (draft?.trim() && Number.isFinite(typed)) onChange(Math.min(max, Math.max(min, typed)));
    setDraft(null);
  };

  return (
    <div className={styles.field}>
      <div className={styles.label}>
        <label htmlFor={id}>{label}</label>
        <span id={`${id}-range`}>
          {min} to {max}
        </span>
      </div>
      <div className={styles.box}>
        <input
          id={id}
          type="text"
          inputMode="numeric"
          value={draft ?? value}
          disabled={disabled}
          aria-describedby={`${id}-range`}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => event.key === 'Enter' && commit()}
        />
        {unit && <span>{unit}</span>}
      </div>
      <input
        type="range"
        min={min}
        max={max}
        value={value}
        disabled={disabled}
        aria-label={`${label} slider`}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </div>
  );
}
