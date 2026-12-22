import { Link } from 'react-router';
import { Story } from '../components/Story';
import styles from './EngineeringPage.module.css';

/** Copied from the benchmark section of the repository README. */
const RUNS = [
  { setup: 'Docker Compose, one API container', rate: '3,334', p50: '39', p975: '53', p99: '170' },
  { setup: 'One Node process on the host', rate: '5,000', p50: '31', p975: '71', p99: '73' },
  { setup: 'Nginx with two API containers', rate: '5,002', p50: 'Not reported', p975: '98', p99: '245' },
];

const TOPICS = [
  {
    title: 'Why row locks struggle in a burst',
    source: 'Reasoning. This repository has no row-lock benchmark.',
    body: [
      'The usual approach is SELECT … FOR UPDATE on the item row. It is correct, but every buyer of the same item waits for the same lock.',
      'Each waiting request also keeps a database connection. A pool of 10 connections fills at once, and requests that only want to hear “sold out” wait in the same line.',
    ],
  },
  {
    title: 'Why a Lua script is enough',
    source: 'Tested. Test 1 sends 20 buyers for one unit and expects exactly 1 reservation.',
    body: [
      'Redis runs one script at a time. The stock check, the decrement, the hold and the event happen with nothing in between, so no lock is needed.',
      'The work is a few in-memory operations, so waiting for the script ahead is short. The cost is that a slow script would block all of Redis, which is why this one contains no loops.',
    ],
  },
  {
    title: 'Why a stream and not only Pub/Sub',
    source: 'Tested. Test 6 recovers an entry from a crashed worker.',
    body: [
      'Pub/Sub delivers to whoever is listening and then forgets. If the database worker were restarting, those orders would never reach PostgreSQL.',
      'A stream entry stays until the worker acknowledges it, and the worker does so only after the database write. RushLock uses Pub/Sub only for browser notices, where a lost message does no harm.',
    ],
  },
  {
    title: 'Why writes go to the database in batches',
    source: 'Measured. PostgreSQL showed 3 active connections in the 10,000-request benchmark.',
    body: [
      'The worker writes when it has 50 records or when 500 ms have passed. One INSERT with 50 rows needs far fewer round trips than 50 separate ones.',
      'The price is delay: PostgreSQL trails Redis by up to about a batch. Live stock is therefore always read from Redis.',
    ],
  },
  {
    title: 'Why holds must expire',
    source: 'Tested. Test 5 checks a late payment, the restored unit and a second purchase.',
    body: [
      'A buyer who reserves and leaves would otherwise keep the unit forever. Each hold has a deadline, and a worker looks for overdue holds every 2 seconds.',
      'Payment and reclaim are both scripts that remove the same hold. Whichever runs first wins, and the other finds nothing to do.',
    ],
  },
  {
    title: 'How a retry avoids a second order',
    source: 'Tested. Tests 2, 7 and 8 cover duplicates, slow requests and a crash.',
    body: [
      'The first layer saves the HTTP answer under the buyer and key. A repeat gets the saved answer. A repeat that arrives while the first is still running gets 409.',
      'The second layer is inside the script. If the API crashes after reserving but before saving its answer, the script still finds the original order for that key.',
    ],
  },
];

export function EngineeringPage() {
  return (
    <div className="page">
      <title>Engineering | RushLock</title>
      <header className="page-head">
        <div>
          <h1>Engineering</h1>
          <p>Why RushLock is built this way. Each section says whether its claim is measured, tested or reasoned.</p>
        </div>
      </header>

      <div>
        <Story />
        <p className={styles.more}>
          For every part, file and failure case, open the <Link to="/system">system map</Link>.
        </p>
      </div>

      <section aria-labelledby="bench-title">
        <h2 id="bench-title">Measured: 10,000 requests for 100 units</h2>
        <p className={`muted ${styles.lead}`}>
          Results from the project README, run on one local machine with 200 connections. They are not live, and your
          machine will give different numbers.
        </p>
        <dl className={styles.headline}>
          <div>
            <dd>100</dd>
            <dt>reserved</dt>
          </div>
          <div>
            <dd>9,900</dd>
            <dt>told sold out</dt>
          </div>
          <div>
            <dd>0</dd>
            <dt>oversold</dt>
          </div>
          <div>
            <dd>0</dd>
            <dt>server errors</dt>
          </div>
        </dl>
        <div className={styles.scroll} tabIndex={0} role="region" aria-label="Benchmark results">
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">Setup</th>
                <th scope="col">Requests per second</th>
                <th scope="col">Median, ms</th>
                <th scope="col">97.5th percentile, ms</th>
                <th scope="col">99th percentile, ms</th>
              </tr>
            </thead>
            <tbody>
              {RUNS.map((run) => (
                <tr key={run.setup}>
                  <th scope="row">{run.setup}</th>
                  <td>{run.rate}</td>
                  <td>{run.p50}</td>
                  <td>{run.p975}</td>
                  <td>{run.p99}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted small">
          The README calls the fourth column p95. The benchmark script reads the 97.5th percentile, so this page uses that
          name.
        </p>
      </section>

      <div className={styles.topics}>
        {TOPICS.map(({ title, source, body }) => (
          <section key={title}>
            <h2>{title}</h2>
            <div>
              {body.map((paragraph) => (
                <p key={paragraph}>{paragraph}</p>
              ))}
              <p className={styles.source}>{source}</p>
            </div>
          </section>
        ))}
      </div>

      <p>
        Check the main claim yourself: <Link to="/simulator">launch a simulation</Link>.
      </p>
    </div>
  );
}
