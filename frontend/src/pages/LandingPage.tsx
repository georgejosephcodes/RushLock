import { Link } from 'react-router';
import { Icon } from '../components/Icon';
import styles from './LandingPage.module.css';

const PIPELINE = [
  { name: 'Clients', meta: 'Concurrent burst' },
  { name: 'Express API', meta: 'JWT · rate limit' },
  { name: 'Redis Lua', meta: 'Atomic hold' },
  { name: 'Redis Streams', meta: 'Durable log' },
  { name: 'Sync Worker', meta: 'Batched upsert' },
  { name: 'PostgreSQL', meta: 'Final record' },
];

const BENCHMARK = [
  { value: '100', label: 'Reserved' },
  { value: '9,900', label: 'Told sold out' },
  { value: '0', label: 'Oversold', ok: true },
  { value: '5,000', label: 'req/s' },
];

const DESTINATIONS = [
  {
    to: '/operations',
    title: 'Live Operations',
    text: 'Monitor Redis stock, pending holds, stream entries, PostgreSQL sync and real-time events.',
    cta: 'Open dashboard',
  },
  {
    to: '/simulator',
    title: 'Concurrency Simulator',
    text: 'Fire real parallel checkout requests against the API and verify inventory conservation live.',
    cta: 'Launch simulator',
  },
  {
    to: '/reservation',
    title: 'Atomic Lua Script',
    text: 'Step through the backend’s own reserve_stock.lua script and inspect how each race is prevented.',
    cta: 'Walk the script',
  },
];

export function LandingPage() {
  return (
    <div className={styles.wrap}>
      <title>RushLock — High-Concurrency Ticket Booking Engine</title>
      <header className={styles.nav}>
        <Link to="/" className={styles.brand}>
          <span className={styles.mark} aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
          </span>
          RushLock
        </Link>
        <nav aria-label="Landing">
          <Link to="/operations">Operations</Link>
          <Link to="/simulator">Simulator</Link>
          <Link to="/system">System</Link>
          <Link to="/engineering">Engineering</Link>
        </nav>
        <Link to="/operations" className={`button compact primary ${styles.navCta}`}>
          Open app
        </Link>
      </header>

      <main id="main" className={styles.main}>
        <section className={styles.hero} aria-labelledby="hero-title">
          <h1 id="hero-title">10,000 buyers. One hundred tickets. Zero oversold.</h1>
          <p className={styles.lead}>
            RushLock keeps PostgreSQL out of the hot path using atomic Redis Lua reservations, Redis Streams write-behind
            sync, and live Socket.IO order updates.
          </p>
          <div className={styles.actions}>
            <Link to="/operations" className="button primary">
              Open Operations
            </Link>
            <Link to="/simulator" className="button">
              <Icon name="play" size={16} />
              Run the Simulator
            </Link>
          </div>
        </section>

        <dl className={styles.proof} aria-label="Benchmark summary">
          {BENCHMARK.map(({ value, label, ok }) => (
            <div key={label} data-ok={ok || undefined}>
              <dd>{value}</dd>
              <dt>{label}</dt>
            </div>
          ))}
        </dl>

        <section className={styles.section} aria-labelledby="flow-title">
          <div className={styles.sectionHead}>
            <h2 id="flow-title">How one checkout flows</h2>
            <Link to="/system" className={styles.textLink}>
              Explore system map
            </Link>
          </div>
          <ol className={styles.pipeline}>
            {PIPELINE.map(({ name, meta }, i) => (
              <li key={name} data-hot={i === 2 || undefined}>
                <span>{name}</span>
                <small>{meta}</small>
              </li>
            ))}
          </ol>
        </section>

        <section className={styles.section} aria-labelledby="explore-title">
          <h2 id="explore-title" className="visually-hidden">
            Explore RushLock
          </h2>
          <div className={styles.grid}>
            {DESTINATIONS.map(({ to, title, text, cta }) => (
              <Link key={to} to={to} className={styles.card}>
                <h3>{title}</h3>
                <p>{text}</p>
                <span>{cta}</span>
              </Link>
            ))}
          </div>
        </section>
      </main>

      <footer className={styles.footer}>
        <span>RushLock</span>
        <nav aria-label="Footer">
          <Link to="/operations">Operations</Link>
          <Link to="/engineering">Engineering</Link>
          <Link to="/system">System</Link>
          <Link to="/admin">Admin</Link>
        </nav>
      </footer>
    </div>
  );
}

