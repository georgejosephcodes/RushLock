import styles from './Legend.module.css';

export type Swatch = 'available' | 'pending' | 'ok' | 'refused' | 'bad' | 'sync' | 'line' | 'path' | 'code';

type Props = { title: string; items: { swatch: Swatch; label: string }[] };

export function Legend({ title, items }: Props) {
  return (
    <div className={styles.legend}>
      <strong>{title}</strong>
      <ul>
        {items.map(({ swatch, label }) => (
          <li key={label}>
            <i data-swatch={swatch} aria-hidden="true" />
            {label}
          </li>
        ))}
      </ul>
    </div>
  );
}
