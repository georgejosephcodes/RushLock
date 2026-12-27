import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { Toaster } from '../components/Toaster';
import { AdminPage } from './AdminPage';
import { LandingPage } from './LandingPage';
import { OperationsPage } from './OperationsPage';
import { ReservationPage } from './ReservationPage';
import { SimulatorPage } from './SimulatorPage';
import { SystemPage } from './SystemPage';

const render = (element: React.ReactElement) => renderToStaticMarkup(<MemoryRouter>{element}</MemoryRouter>);

describe('page SSR smoke checks', () => {
  test('renders LandingPage with links into the app', () => {
    const html = render(<LandingPage />);
    expect(html).toContain('Zero oversold');
    expect(html).toContain('href="/operations"');
    expect(html).toContain('href="/simulator"');
  });

  test('renders OperationsPage with loading skeleton and provenance badges', () => {
    const html = render(<OperationsPage />);
    expect(html).toContain('Operations');
    expect(html).toContain('Live');
    expect(html).toContain('Derived');
    expect(html).toContain('Local');
  });

  test('renders SimulatorPage controls and empty state', () => {
    const html = render(<SimulatorPage />);
    expect(html).toContain('Concurrency simulator');
    expect(html).toContain('Launch simulation');
    expect(html).toContain('simulated locally');
  });

  test('renders AdminPage locked gate', () => {
    const html = render(<AdminPage />);
    expect(html).toContain('This page is locked');
    expect(html).toContain('Access code');
  });

  test('renders ReservationPage with backend Lua source', () => {
    const html = render(<ReservationPage />);
    expect(html).toContain('reserve_stock.lua');
    expect(html).toContain('Atomic reservation');
  });

  test('renders SystemPage architecture map and lifecycle', () => {
    const html = render(<SystemPage />);
    expect(html).toContain('Architecture');
    expect(html).toContain('Life of a unit');
  });

  test('renders Toaster and ErrorBoundary cleanly', () => {
    expect(render(<Toaster />)).toContain('aria-live="polite"');
    expect(render(<ErrorBoundary><p>Healthy</p></ErrorBoundary>)).toContain('Healthy');
  });
});

