import { useEffect, useRef } from 'react';
import { Link, NavLink, Route, Routes, useLocation } from 'react-router';
import styles from './App.module.css';
import { Icon, type IconName } from './components/Icon';
import { DEMO } from './lib/simulator';
import { socketState, type SocketState } from './lib/socket';
import { useStore } from './lib/store';
import { telemetry, useTelemetryPolling } from './lib/telemetry';
import { AdminPage } from './pages/AdminPage';
import { EngineeringPage } from './pages/EngineeringPage';
import { OperationsPage } from './pages/OperationsPage';
import { ReservationPage } from './pages/ReservationPage';
import { SimulatorPage } from './pages/SimulatorPage';
import { SystemPage } from './pages/SystemPage';

const PAGES: { to: string; label: string; icon: IconName }[] = [
  { to: '/', label: 'Operations', icon: 'operations' },
  { to: '/simulator', label: 'Simulator', icon: 'simulator' },
  { to: '/reservation', label: 'Reservation', icon: 'reservation' },
  { to: '/system', label: 'System', icon: 'system' },
  { to: '/engineering', label: 'Engineering', icon: 'engineering' },
  { to: '/admin', label: 'Admin', icon: 'admin' },
];

const SOCKET_TEXT: Record<SocketState, string> = {
  connecting: 'Connecting',
  connected: 'Connected',
  offline: 'Reconnecting',
  unauthorized: DEMO ? 'Starts with a run' : 'Needs a token',
};

function Status() {
  const { health, metrics, metricsFailed } = useStore(telemetry);
  const socket = useStore(socketState);
  const rows = [
    {
      label: 'API',
      text: !health ? 'Connecting' : health.ok ? `Healthy, ${health.rtt} ms` : 'No answer',
      tone: !health ? 'wait' : health.ok ? 'ok' : 'bad',
    },
    {
      label: 'Redis and PostgreSQL',
      text: metricsFailed ? 'Metrics failed' : metrics ? 'Answering' : 'Connecting',
      tone: metricsFailed ? 'bad' : metrics ? 'ok' : 'wait',
    },
    { label: 'Live events', text: SOCKET_TEXT[socket], tone: socket === 'connected' ? 'ok' : 'wait' },
  ];
  return (
    <dl className={styles.status}>
      {rows.map(({ label, text, tone }) => (
        <div key={label} data-tone={tone}>
          <dt>{label}</dt>
          <dd>{text}</dd>
        </div>
      ))}
    </dl>
  );
}

export function App() {
  useTelemetryPolling();
  const { pathname } = useLocation();
  const main = useRef<HTMLElement>(null);
  const lastPath = useRef(pathname);
  const { health } = useStore(telemetry);

  useEffect(() => {
    if (lastPath.current === pathname) return;
    lastPath.current = pathname;
    window.scrollTo(0, 0);
    main.current?.focus({ preventScroll: true });
  }, [pathname]);

  return (
    <div className={styles.shell}>
      <a className={styles.skip} href="#main">
        Skip to content
      </a>
      <header className={styles.rail}>
        <Link to="/" className={styles.brand}>
          <span className={styles.mark} aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
          </span>
          RushLock
        </Link>
        <nav className={styles.nav} aria-label="Main">
          {PAGES.map(({ to, label, icon }) => (
            <NavLink key={to} to={to} end={to === '/'}>
              <Icon name={icon} />
              {label}
            </NavLink>
          ))}
        </nav>
        <Status />
      </header>
      <main id="main" ref={main} tabIndex={-1}>
        {health && !health.ok && (
          <p className={styles.alert} role="alert">
            The API is not answering. This page keeps trying. Numbers below are the last ones received.
          </p>
        )}
        <Routes>
          <Route index element={<OperationsPage />} />
          <Route path="simulator" element={<SimulatorPage />} />
          <Route path="reservation" element={<ReservationPage />} />
          <Route path="system" element={<SystemPage />} />
          <Route path="engineering" element={<EngineeringPage />} />
          <Route path="admin" element={<AdminPage />} />
          <Route
            path="*"
            element={
              <div className="page">
                <title>Page not found | RushLock</title>
                <h1>Page not found</h1>
                <p>
                  <Link to="/">Go to Operations</Link>
                </p>
              </div>
            }
          />
        </Routes>
      </main>
    </div>
  );
}
