import { count } from '../lib/format';
import styles from './UnitBar.module.css';

export type UnitTone = 'available' | 'held' | 'confirmed';
type Part = { tone: UnitTone; label: string; value: number };

/** One whole split into parts. The legend carries every number. */
export function UnitBar({ parts }: { parts: Part[] }) {
  return (
    <div>
      <div className={styles.bar} aria-hidden="true">
        {parts.map(
          ({ tone, value }) => value > 0 && <span key={tone} data-tone={tone} style={{ flexGrow: value }} />,
        )}
      </div>
      <dl className={styles.legend}>
        {parts.map(({ tone, label, value }) => (
          <div key={tone} data-tone={tone}>
            <dt>{label}</dt>
            <dd>{count(value)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
