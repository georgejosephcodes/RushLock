import type { Run } from '../lib/run';
import { Legend } from './Legend';
import { UnitBar } from './UnitBar';
import styles from './UnitGrid.module.css';

const MAX_CELLS = 600;

/** One cell per unit. Redis only counts units, so a cell's position has no meaning in the backend. */
export function UnitGrid({ run }: { run: Run }) {
  const stateOf = (slot: number | null) =>
    slot === null ? 'available' : run.lanes[slot].order === 'confirmed' ? 'confirmed' : 'held';
  const states = run.slots.map(stateOf);
  const total = (state: string) => states.filter((candidate) => candidate === state).length;
  const summary = `${total('available')} available, ${total('held')} held, ${total('confirmed')} confirmed`;

  if (states.length > MAX_CELLS) {
    return (
      <UnitBar
        parts={[
          { tone: 'available', label: 'Available', value: total('available') },
          { tone: 'held', label: 'Held', value: total('held') },
          { tone: 'confirmed', label: 'Confirmed', value: total('confirmed') },
        ]}
      />
    );
  }

  const size = states.length <= 30 ? 'large' : states.length <= 150 ? 'medium' : 'small';
  return (
    <div className={styles.wrap}>
      <div className={styles.grid} data-size={size} role="img" aria-label={`Units: ${summary}`}>
        {states.map((state, i) => (
          <span key={i} data-state={state} />
        ))}
      </div>
      <Legend
        title="One square is one unit"
        items={[
          { swatch: 'available', label: 'Available' },
          { swatch: 'pending', label: 'Held' },
          { swatch: 'ok', label: 'Confirmed' },
        ]}
      />
    </div>
  );
}
