import { lazy, Suspense, useEffect, useRef } from 'react';
import { Link, NavLink, Route, Routes, useLocation } from 'react-router';
import styles from './App.module.css';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Icon, type IconName } from './components/Icon';
import { Toaster } from './components/Toaster';
import { clockTime } from './lib/format';
import { DEMO } from './lib/simulator';
import { reconnect, socketState, type SocketState } from './lib/socket';
import { useStore } from './lib/store';
import { poll, telemetry, useTelemetryPolling } from './lib/telemetry';

const LandingPage = lazy(() => import('./pages/LandingPage').then((m) => ({ default: m.LandingPage })));
const OperationsPage = lazy(() => import('./pages/OperationsPage').then((m) => ({ default: m.OperationsPage })));
const SimulatorPage = lazy(() => import('./pages/SimulatorPage').then((m) => ({ default: m.SimulatorPage })));
const ReservationPage = lazy(() => import('./pages/ReservationPage').then((m) => ({ default: m.ReservationPage })));
const SystemPage = lazy(() => import('./pages/SystemPage').then((m) => ({ default: m.SystemPage })));
const EngineeringPage = lazy(() => import('./pages/EngineeringPage').then((m) => ({ default: m.EngineeringPage })));
const AdminPage = lazy(() => import('./pages/AdminPage').then((m) => ({ default: m.AdminPage })));

const PAGES: { to: string; label: string; icon: IconName }[] = [
  { to: '/operations', label: 'Operations', icon: 'operations' },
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
  const { health, metrics, metricsFailed, at } = useStore(telemetry);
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
    {
      label: 'Live events',
      text: SOCKET_TEXT[socket],
      tone: socket === 'connected' ? 'ok' : socket === 'offline' ? 'bad' : 'wait',
    },
  ];
  return (
    <div className={styles.statusWrap}>
      <dl className={styles.status}>
        {rows.map(({ label, text, tone }) => (
          <div key={label} data-tone={tone} title={`${label}: ${text}`}>
            <dt>{label}</dt>
            <dd>{text}</dd>
          </div>
        ))}
      </dl>
      {at > 0 && <p className={styles.updated}>Updated {clockTime(at)}</p>}
      {socket === 'offline' && (
        <button type="button" className={`button compact ${styles.reconnect}`} onClick={() => void reconnect()}>
          Reconnect events
        </button>
      )}
    </div>
  );
}

function PageFallback() {
  return (
    <div className="page" role="status" aria-label="Loading page">
      <div className="skeleton-line" style={{ width: '16rem', height: '2.25rem' }} />
      <div className="skeleton-block" style={{ height: '7rem' }} />
      <div className="skeleton-block" style={{ height: '16rem' }} />
    </div>
  );
}

export function App() {
  useTelemetryPolling();
  const { pathname } = useLocation();
  const main = useRef<HTMLElement>(null);
  const lastPath = useRef(pathname);
  const { health, metricsFailed, metricsError, at, polling } = useStore(telemetry);

  useEffect(() => {
    if (lastPath.current === pathname) return;
    lastPath.current = pathname;
    window.scrollTo(0, 0);
    main.current?.focus({ preventScroll: true });
  }, [pathname]);

  const showOutage = Boolean(health && !health.ok);
  const showStale = !showOutage && metricsFailed && at > 0;

  if (pathname === '/') {
    return (
      <>
        <ErrorBoundary resetKey={pathname}>
          <Suspense fallback={<PageFallback />}>
            <LandingPage />
          </Suspense>
        </ErrorBoundary>
        <Toaster />
      </>
    );
  }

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
        {showOutage && (
          <div className={styles.alert} role="alert">
            <p>
              The API is not answering. This page keeps trying.{at > 0 ? ` Numbers below are from ${clockTime(at)}.` : ''}
            </p>
            <button type="button" className="button compact" disabled={polling} onClick={() => void poll({ force: true })}>
              Retry now
            </button>
          </div>
        )}
        {showStale && (
          <div className={`${styles.alert} ${styles.warnAlert}`} role="status">
            <p>
              {metricsError ?? 'Metrics refresh failed.'} Showing last known reading from {clockTime(at)}.
            </p>
            <button type="button" className="button compact" disabled={polling} onClick={() => void poll({ force: true })}>
              Retry
            </button>
          </div>
        )}
        <ErrorBoundary resetKey={pathname}>
          <Suspense fallback={<PageFallback />}>
            <Routes>
              <Route path="operations" element={<OperationsPage />} />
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
                      <Link to="/operations">Go to Operations</Link>
                    </p>
                  </div>
                }
              />
            </Routes>
          </Suspense>
        </ErrorBoundary>
      </main>
      <Toaster />
    </div>
  );
}
