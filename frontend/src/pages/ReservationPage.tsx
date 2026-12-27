import { useEffect, useRef, useState } from 'react';
import { Legend } from '../components/Legend';
import { luaLines, rangeOf, steps, type StepId } from '../lib/lua';
import styles from './ReservationPage.module.css';

type Case = {
  id: string;
  label: string;
  /** Last step that runs. */
  stopsAt: StepId;
  start: { stock: number; buyers: string; mapping: string };
  answer: string;
};

const CASES: Case[] = [
  {
    id: 'available',
    label: 'One unit left',
    stopsAt: 'mapping',
    start: { stock: 1, buyers: 'empty', mapping: 'none' },
    answer: 'The API answers 202 with the new order and its deadline.',
  },
  {
    id: 'soldOut',
    label: 'Sold out',
    stopsAt: 'stock',
    start: { stock: 0, buyers: 'buyer_a', mapping: 'none' },
    answer: 'The script returns 0 and changes nothing. The API answers 409 SOLD_OUT.',
  },
  {
    id: 'repeat',
    label: 'Same buyer, new request',
    stopsAt: 'cap',
    start: { stock: 1, buyers: 'buyer_b', mapping: 'none' },
    answer: 'The script returns 3 and changes nothing. The API answers 409 ALREADY_RESERVED.',
  },
  {
    id: 'retry',
    label: 'Same request again',
    stopsAt: 'replay',
    start: { stock: 0, buyers: 'buyer_b', mapping: 'order_7f' },
    answer: 'The script returns the first order. The API answers 202 with the same order ID.',
  },
];

function stateAfter(example: Case, last: number) {
  const ran = (id: StepId) => example.id === 'available' && steps.findIndex((step) => step.id === id) <= last;
  const { stock, buyers, mapping } = example.start;
  return [
    { key: 'item:{id}:stock', value: String(ran('take') ? stock - 1 : stock), step: 'take' },
    { key: 'item:{id}:buyers', value: ran('take') ? 'buyer_b' : buyers, step: 'take' },
    { key: 'hold:{orderId}', value: ran('hold') ? 'buyer_b, item, deadline' : 'none', step: 'hold' },
    { key: 'holds:expiry', value: ran('expiry') ? 'order_7f at deadline' : 'not listed', step: 'expiry' },
    { key: 'orders:stream', value: ran('event') ? 'OrderReserved' : 'no new entry', step: 'event' },
    { key: 'reservation:idempotency', value: ran('mapping') ? 'order_7f' : mapping, step: 'mapping' },
  ];
}

const PIPELINE: { label: string; scope: 'sync' | 'async'; steps: StepId[] }[] = [
  { label: 'Replay check', scope: 'sync', steps: ['replay'] },
  { label: '1/user cap', scope: 'sync', steps: ['cap'] },
  { label: 'Stock check', scope: 'sync', steps: ['stock'] },
  { label: 'DECR + buyer', scope: 'sync', steps: ['take'] },
  { label: 'Redis TIME', scope: 'sync', steps: ['time'] },
  { label: 'Hold + expiry', scope: 'sync', steps: ['hold', 'expiry'] },
  { label: 'Stream XADD', scope: 'sync', steps: ['event', 'mapping'] },
  { label: 'PG write-behind', scope: 'async', steps: [] },
];

export function ReservationPage() {
  const [example, setExample] = useState(CASES[0]);
  const [index, setIndex] = useState(0);
  const code = useRef<HTMLPreElement>(null);

  const last = steps.findIndex((step) => step.id === example.stopsAt);
  const step = steps[index];
  const [from, to] = rangeOf(step);

  useEffect(() => {
    const box = code.current;
    const line = box?.querySelector<HTMLElement>(`[data-line="${from}"]`);
    // Scrolls only the code box, never the page.
    if (box && line) box.scrollTop = line.offsetTop - box.clientHeight / 3;
  }, [from]);

  return (
    <div className="page">
      <title>Atomic reservation | RushLock</title>
      <header className="page-head">
        <div>
          <h1>Atomic reservation</h1>
          <p>
            One Lua script decides who gets a unit. Redis runs a script from start to end before it runs any other command.
            Step through the backend’s own file below.
          </p>
        </div>
      </header>

      <section aria-labelledby="script-title">
        <div className={styles.bar}>
          <h2 id="script-title">reserve_stock.lua</h2>
          <div className="choices" role="group" aria-label="Example">
            {CASES.map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                aria-pressed={candidate === example}
                onClick={() => {
                  setExample(candidate);
                  setIndex(0);
                }}
              >
                {candidate.label}
              </button>
            ))}
          </div>
        </div>

        <div className={styles.legend}>
          <Legend
            title="Colors"
            items={[
              { swatch: 'code', label: 'Code that runs in this step' },
              { swatch: 'ok', label: 'Value this step just changed' },
            ]}
          />
          <p className="muted small">Crossed-out steps do not run in the chosen example.</p>
        </div>

        <ol className={styles.pipeline} aria-label="Reservation execution stages">
          {PIPELINE.map(({ label, scope, steps: stageSteps }) => {
            const active = stageSteps.includes(step.id);
            const reachable = scope === 'async' || stageSteps.some((id) => steps.findIndex((s) => s.id === id) <= last);
            return (
              <li
                key={label}
                data-scope={scope}
                data-active={active}
                data-skipped={!reachable}
              >
                <span>{label}</span>
                <small>{scope === 'sync' ? 'Redis Lua' : 'Async worker'}</small>
              </li>
            );
          })}
        </ol>

        <div className={styles.explorer}>
          <ol className={styles.steps}>
            {steps.map(({ id, title }, i) => (
              <li key={id}>
                <button
                  type="button"
                  disabled={i > last}
                  aria-current={i === index ? 'step' : undefined}
                  onClick={() => setIndex(i)}
                >
                  <span>{i + 1}</span>
                  {title}
                </button>
              </li>
            ))}
          </ol>

          <pre ref={code} className={`panel ${styles.code}`} tabIndex={0} aria-label="Source of reserve_stock.lua">
            {luaLines.map((line, i) => (
              <span
                key={i}
                data-line={i + 1}
                data-active={i + 1 >= from && i + 1 <= to}
                data-comment={line.startsWith('--')}
              >
                {line || ' '}
              </span>
            ))}
          </pre>

          <div className={styles.explain}>
            <div aria-live="polite">
              <h3>{step.title}</h3>
              <p>{step.text}</p>
              {index === last && <p className={styles.answer}>{example.answer}</p>}
            </div>
            <div className={styles.controls}>
              <button type="button" className="button" disabled={index === 0} onClick={() => setIndex(index - 1)}>
                Back
              </button>
              <button type="button" className="button" disabled={index === last} onClick={() => setIndex(index + 1)}>
                Next step
              </button>
            </div>
            <table className={styles.state}>
              <caption>Redis after this step (example values)</caption>
              <tbody>
                {stateAfter(example, index).map(({ key, value, step: changedBy }) => (
                  <tr key={key} data-changed={example.id === 'available' && changedBy === step.id}>
                    <th scope="row">{key}</th>
                    <td>{value}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <Race />
    </div>
  );
}

function Race() {
  return (
    <section aria-labelledby="race-title">
      <h2 id="race-title">Two buyers, one unit</h2>
      <p className={`muted ${styles.lead}`}>
        This is an illustration, not a recording. The left side shows what could happen if the API sent each command on its
        own. RushLock does what the right side shows.
      </p>
      <div className={styles.race}>
        <RaceTable
          title="Separate commands"
          rows={[
            ['GET stock, reads 1', '1', ''],
            ['', '1', 'GET stock, reads 1'],
            ['DECR stock', '0', ''],
            ['', '-1', 'DECR stock'],
          ]}
          result="Both buyers saw one unit, so both took it. One unit is oversold."
        />
        <RaceTable
          title="One script"
          rows={[
            ['Script starts, reads 1', '1', 'Waits'],
            ['DECR, hold, event', '0', 'Waits'],
            ['Script ends, reserved', '0', 'Waits'],
            ['', '0', 'Script reads 0, sold out'],
          ]}
          result="Buyer B’s script cannot start until A’s has finished, so it reads the new stock."
          good
        />
      </div>
    </section>
  );
}

function RaceTable({ title, rows, result, good }: { title: string; rows: string[][]; result: string; good?: boolean }) {
  return (
    <div className={`panel ${styles.raceTable}`} data-good={good}>
      <h3>{title}</h3>
      <table>
        <thead>
          <tr>
            <th scope="col">Buyer A</th>
            <th scope="col">Stock</th>
            <th scope="col">Buyer B</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([a, stock, b], i) => (
            <tr key={i}>
              <td data-idle={a === 'Waits'}>{a}</td>
              <td data-negative={stock === '-1'}>{stock}</td>
              <td data-idle={b === 'Waits'}>{b}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>{result}</p>
    </div>
  );
}
