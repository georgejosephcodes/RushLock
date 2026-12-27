import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Icon } from '../components/Icon';
import { Legend } from '../components/Legend';
import {
  deleteItems,
  getItems,
  getSecurityReport,
  isDead,
  isOld,
  isSimulation,
  lock,
  openSession,
  session,
  setTotalStock,
  taken,
  type AdminItem,
  type SecurityReport,
  type StockUpdateResult,
} from '../lib/admin';
import { count, duration, plural } from '../lib/format';
import { useStore } from '../lib/store';
import { serverNow } from '../lib/telemetry';
import { notify } from '../lib/toast';
import { useDebouncedValue } from '../lib/useDebouncedValue';
import styles from './AdminPage.module.css';

function SessionBadge({ expiresAt }: { expiresAt: number | null }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!expiresAt) return;
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [expiresAt]);

  if (!expiresAt) return null;
  const remaining = expiresAt - now;
  if (remaining <= 0) {
    return (
      <span className={styles.sessionBadge} data-tone="warn">
        Session ending
      </span>
    );
  }
  const low = remaining < 5 * 60_000;
  return (
    <span className={styles.sessionBadge} data-tone={low ? 'warn' : 'ok'}>
      Session: {remaining < 60_000 ? duration(remaining) : `${Math.ceil(remaining / 60_000)}m left`}
    </span>
  );
}

export function AdminPage() {
  const { token, expiresAt } = useStore(session);
  const [view, setView] = useState<'items' | 'security'>('items');
  return (
    <div className="page">
      <title>Admin | RushLock</title>
      <header className="page-head">
        <div>
          <h1>Admin</h1>
          <p>Edit stock, delete items and old simulations, and review how this server is protected.</p>
        </div>
        {token && (
          <div className={styles.actions}>
            <SessionBadge expiresAt={expiresAt} />
            <div className="choices" role="group" aria-label="Admin section">
              <button type="button" aria-pressed={view === 'items'} onClick={() => setView('items')}>
                Items
              </button>
              <button type="button" aria-pressed={view === 'security'} onClick={() => setView('security')}>
                Security report
              </button>
            </div>
            <button type="button" className="button" onClick={() => lock()}>
              Lock page
            </button>
          </div>
        )}
      </header>
      {!token ? <Gate /> : view === 'items' ? <Items /> : <Report />}
    </div>
  );
}

function explain(status: number, code: string | undefined, retryAfter: number | undefined, timedOut?: boolean) {
  if (status === 429) return `Too many attempts. Wait ${plural(retryAfter ?? 5, 'second')}, then try again.`;
  if (code === 'WRONG_CODE') return 'That code is not right. Check SECURITY_CODE in backend/.env.';
  if (code === 'DISABLED') return 'This page is turned off. Set SECURITY_CODE in backend/.env and restart the API.';
  if (status === 404) return 'This API has no admin page yet. Restart the backend with the latest code.';
  if (timedOut) return 'The request timed out. Try again.';
  return 'The API did not answer. Check that the backend is running, then try again.';
}

function Gate() {
  const { notice } = useStore(session);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!code.trim()) {
      setError('Enter the access code.');
      input.current?.focus();
      return;
    }
    setBusy(true);
    const { status, body, timedOut } = await openSession(code.trim());
    setBusy(false);
    if (status === 201 && body?.token) {
      const expiresAt =
        typeof body.expiresInSeconds === 'number' && body.expiresInSeconds > 0
          ? Date.now() + body.expiresInSeconds * 1000
          : null;
      session.set({ token: body.token, expiresAt, notice: '' });
      notify('Admin session opened.', 'ok');
      return;
    }
    setError(explain(status, body?.status, body?.retryAfter, timedOut));
    input.current?.focus();
  };

  return (
    <form className={`panel ${styles.gate}`} onSubmit={(event) => void submit(event)} noValidate>
      <Icon name="admin" size={28} />
      <h2>This page is locked</h2>
      {notice ? (
        <p className={styles.notice} role="status">
          {notice}
        </p>
      ) : (
        <p className="muted">Enter the access code to manage items. The session stays in memory only.</p>
      )}
      <label htmlFor="access-code">Access code</label>
      <input
        ref={input}
        id="access-code"
        type="password"
        autoComplete="off"
        value={code}
        aria-invalid={Boolean(error)}
        aria-describedby="access-error"
        onChange={(event) => {
          setCode(event.target.value);
          setError('');
        }}
      />
      <p id="access-error" className={styles.error} role="alert">
        {error}
      </p>
      <button type="submit" className="button primary" disabled={busy}>
        {busy ? 'Checking…' : 'Open admin page'}
      </button>
    </form>
  );
}

type Filter = 'all' | 'simulations' | 'dead' | 'old';

const FILTERS: { id: Filter; label: string; help: string; test: (item: AdminItem, now: number) => boolean }[] = [
  { id: 'all', label: 'All', help: 'Every item in the database.', test: () => true },
  { id: 'simulations', label: 'Simulations', help: 'Items created by the simulator.', test: isSimulation },
  { id: 'dead', label: 'Dead', help: 'Nothing left to sell and nobody still paying.', test: isDead },
  { id: 'old', label: 'Older than a day', help: 'Created more than 24 hours ago.', test: isOld },
];

function age(createdAt: string, now: number) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(createdAt)) / 60_000));
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${plural(hours, 'hour')} ago` : `${plural(Math.floor(hours / 24), 'day')} ago`;
}

function TableSkeleton() {
  return (
    <div className={styles.skeleton} role="status" aria-label="Loading items">
      {Array.from({ length: 5 }, (_, i) => (
        <div key={i} className="skeleton-line" />
      ))}
    </div>
  );
}

function Items() {
  const [items, setItems] = useState<AdminItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const debouncedQuery = useDebouncedValue(query.trim().toLowerCase(), 180);
  /** Items waiting for confirmation. */
  const [doomed, setDoomed] = useState<AdminItem[]>([]);
  const [editing, setEditing] = useState<AdminItem | null>(null);
  const [message, setMessage] = useState('');
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    const next = await getItems(controller.signal);
    if (controller.signal.aborted) return;
    setLoading(false);
    setFailed(!next);
    if (next) setItems(next);
  }, []);

  useEffect(() => {
    void load();
    return () => abortRef.current?.abort();
  }, [load]);

  const now = serverNow();
  const current = FILTERS.find(({ id }) => id === filter)!;
  const shown = useMemo(() => {
    if (!items) return [];
    return items.filter((item) => {
      if (!current.test(item, now)) return false;
      if (!debouncedQuery) return true;
      return item.title.toLowerCase().includes(debouncedQuery) || item.id.toLowerCase().includes(debouncedQuery);
    });
  }, [items, current, now, debouncedQuery]);

  if (!items) {
    return failed ? (
      <div className={`panel ${styles.errorState}`}>
        <p>The items did not load. Check that the API is reachable and try again.</p>
        <button type="button" className="button" onClick={() => void load()}>
          Try again
        </button>
      </div>
    ) : (
      <TableSkeleton />
    );
  }

  // Bulk deletion never takes a unit away from a buyer who is still paying.
  const deletable = shown.filter((item) => item.held === 0);
  const kept = shown.length - deletable.length;

  const remove = async () => {
    setMutating(true);
    const result = await deleteItems(doomed.map((item) => item.id));
    setMutating(false);
    setDoomed([]);
    const text = result.complete
      ? `${plural(result.items, 'item')} deleted.`
      : `Deletion stopped after ${plural(result.items, 'item')}. The rest are unchanged or can be deleted again.`;
    setMessage(text);
    notify(text, result.complete ? 'ok' : 'warn');
    await load();
  };

  const saveStock = async (item: AdminItem, total: number): Promise<StockUpdateResult> => {
    setMutating(true);
    const result = await setTotalStock(item.id, total);
    setMutating(false);
    if (result.ok) {
      setEditing(null);
      const text = `“${item.title}” now has ${plural(total, 'unit')} in total.`;
      setMessage(text);
      notify(text, 'ok');
      await load();
    } else if (result.expired) {
      setEditing(null);
    }
    return result;
  };

  return (
    <section aria-labelledby="admin-items">
      <div className={styles.bar}>
        <h2 id="admin-items">Items and simulations</h2>
        <div className="choices" role="group" aria-label="Filter items">
          {FILTERS.map(({ id, label, test }) => (
            <button key={id} type="button" aria-pressed={filter === id} onClick={() => setFilter(id)}>
              {label} {count(items.filter((item) => test(item, now)).length)}
            </button>
          ))}
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className="button compact"
            disabled={loading || mutating}
            onClick={() => void load()}
          >
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
          {shown.length === 0 ? (
            <button type="button" className={`button compact ${styles.danger}`} disabled>
              Nothing to delete
            </button>
          ) : (
            <>
              {deletable.length > 0 && (
                <button
                  type="button"
                  className={`button compact ${styles.danger}`}
                  disabled={mutating}
                  onClick={() => setDoomed(deletable)}
                >
                  {deletable.length === 1
                    ? 'Delete this item'
                    : kept > 0
                      ? `Delete ${count(deletable.length)} without holds`
                      : `Delete these ${count(deletable.length)} items`}
                </button>
              )}
              {kept > 0 && (
                <button
                  type="button"
                  className={`button compact ${styles.danger}`}
                  disabled={mutating}
                  onClick={() => setDoomed(shown)}
                >
                  {shown.length === 1
                    ? 'Delete item (held)'
                    : `Delete all ${count(shown.length)} (includes held)`}
                </button>
              )}
            </>
          )}
        </div>
      </div>

      <div className={styles.toolbar}>
        <div className={styles.search}>
          <label htmlFor="admin-search" className="visually-hidden">
            Search items by title or ID
          </label>
          <input
            id="admin-search"
            type="search"
            placeholder="Filter by title or ID…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query && (
            <button type="button" className="button compact" onClick={() => setQuery('')}>
              Clear
            </button>
          )}
        </div>
        <p className="muted small">
          {current.help}
          {kept > 0 && ` ${plural(kept, 'item')} still ${kept === 1 ? 'has' : 'have'} units on hold — deleting them cancels active holds.`}
        </p>
      </div>

      <p className={styles.message} role="status">
        {failed ? 'The list could not be refreshed. It may be out of date.' : message}
      </p>

      {shown.length === 0 ? (
        <p className={styles.empty}>
          {items.length === 0
            ? 'No items yet. Launch a simulation to create one, or seed via POST /api/items with x-admin-token.'
            : debouncedQuery
              ? 'No items match your search.'
              : 'No items in this group.'}
        </p>
      ) : (
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">Item</th>
              <th scope="col">Created</th>
              <th scope="col">Left</th>
              <th scope="col">Held</th>
              <th scope="col">Confirmed</th>
              <th scope="col">Expired</th>
              <th scope="col">
                <span className="visually-hidden">Action</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((item) => (
              <tr key={item.id}>
                <th scope="row">
                  {item.title}
                  {isDead(item) && <span className={styles.dead}>Dead</span>}
                </th>
                <td data-label="Created">{age(item.created_at, now)}</td>
                <td data-label="Left">
                  {item.stock === null ? 'Not in Redis' : `${count(item.stock)} of ${count(item.total_stock)}`}
                </td>
                <td data-label="Held">{count(item.held)}</td>
                <td data-label="Confirmed">{count(item.confirmed)}</td>
                <td data-label="Expired">{count(item.expired)}</td>
                <td>
                  <div className={styles.rowActions}>
                    <button
                      type="button"
                      className="button compact"
                      disabled={item.stock === null || mutating}
                      onClick={() => setEditing(item)}
                    >
                      Edit stock<span className="visually-hidden"> of {item.title}</span>
                    </button>
                    <button
                      type="button"
                      className="button compact"
                      disabled={mutating}
                      onClick={() => setDoomed([item])}
                    >
                      Delete<span className="visually-hidden"> {item.title}</span>
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className={`muted small ${styles.note}`}>
        Standalone item creation uses <code>POST /api/items</code> with <code>x-admin-token</code>; it is not exposed
        through this browser session.
      </p>
      {editing && <EditStock item={editing} onCancel={() => setEditing(null)} onSave={saveStock} />}
      {doomed.length > 0 && <Confirm items={doomed} onCancel={() => setDoomed([])} onConfirm={remove} />}
    </section>
  );
}

type EditStockProps = {
  item: AdminItem;
  onCancel: () => void;
  onSave: (item: AdminItem, total: number) => Promise<StockUpdateResult>;
};

const MAX_STOCK = 1_000_000;

function EditStock({ item, onCancel, onSave }: EditStockProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [value, setValue] = useState(String(item.total_stock));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => dialog.current?.showModal(), []);

  const used = taken(item);
  const parsed = value.trim() === '' ? NaN : Number(value);
  const isValidInt = Number.isInteger(parsed);
  const validationError =
    value.trim() === ''
      ? 'Enter a total stock number.'
      : !isValidInt
        ? 'Total units must be a whole number.'
        : parsed < used
          ? `Cannot be below ${count(used)} (units already held or sold).`
          : parsed > MAX_STOCK
            ? `Cannot exceed ${count(MAX_STOCK)}.`
            : '';
  const left = !validationError ? parsed - used : NaN;
  const delta = isValidInt ? parsed - item.total_stock : 0;
  const unchanged = isValidInt && parsed === item.total_stock;

  return (
    <dialog
      ref={dialog}
      className={styles.dialog}
      aria-labelledby="stock-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          if (validationError) {
            setError(validationError);
            return;
          }
          if (unchanged) {
            onCancel();
            return;
          }
          setError('');
          setBusy(true);
          void onSave(item, parsed).then((result) => {
            setBusy(false);
            if (!result.ok && !result.expired) setError(result.error);
          });
        }}
      >
        <h2 id="stock-title">Edit stock of “{item.title}”</h2>
        <label htmlFor="total-stock">Total units</label>
        <input
          id="total-stock"
          type="number"
          min={used}
          max={MAX_STOCK}
          step={1}
          required
          autoFocus
          value={value}
          aria-invalid={Boolean(error || validationError)}
          aria-describedby="stock-help stock-error"
          onChange={(event) => {
            setValue(event.target.value);
            setError('');
          }}
        />
        <p id="stock-help" className="muted small">
          {count(used)} held or sold, {Number.isFinite(left) ? count(left) : '–'} left to sell after saving
          {!validationError && delta !== 0 ? ` (${delta > 0 ? '+' : ''}${count(delta)} change)` : ''}.
        </p>
        <p id="stock-error" className={styles.error} role="alert">
          {error || validationError}
        </p>
        <div className={styles.actions}>
          <button type="button" className="button" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="button primary" disabled={busy || Boolean(validationError) || unchanged}>
            {busy ? 'Saving…' : 'Save stock'}
          </button>
        </div>
      </form>
    </dialog>
  );
}

type ConfirmProps = { items: AdminItem[]; onCancel: () => void; onConfirm: () => Promise<void> };

function Confirm({ items, onCancel, onConfirm }: ConfirmProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => dialog.current?.showModal(), []);

  const sum = (key: 'held' | 'confirmed' | 'expired') => items.reduce((total, item) => total + item[key], 0);
  const held = sum('held');
  const paid = sum('confirmed');
  const orders = held + paid + sum('expired');

  return (
    <dialog
      ref={dialog}
      className={styles.dialog}
      aria-labelledby="confirm-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <h2 id="confirm-title">
        {items.length === 1 ? `Delete “${items[0].title}”?` : `Delete ${count(items.length)} items?`}
      </h2>
      <p>
        {orders > 0 ? `This also deletes ${plural(orders, 'order')}${paid > 0 ? `, ${count(paid)} of them paid` : ''}. ` : ''}
        You cannot undo this.
      </p>
      {held > 0 && (
        <p className={styles.error}>
          {held === 1 ? '1 buyer is' : `${count(held)} buyers are`} still paying and will lose their unit.
        </p>
      )}
      <div className={styles.actions}>
        <button type="button" className="button" disabled={busy} onClick={onCancel}>
          Keep
        </button>
        <button
          type="button"
          className={`button ${styles.danger}`}
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void onConfirm();
          }}
        >
          {busy ? 'Deleting…' : 'Delete for good'}
        </button>
      </div>
    </dialog>
  );
}

function Report() {
  const [report, setReport] = useState<SecurityReport | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    const next = await getSecurityReport(controller.signal);
    if (controller.signal.aborted) return;
    setLoading(false);
    setFailed(!next);
    if (next) setReport(next);
  }, []);

  useEffect(() => {
    void load();
    return () => abortRef.current?.abort();
  }, [load]);

  if (!report) {
    return failed ? (
      <div className={`panel ${styles.errorState}`}>
        <p>The security report did not load.</p>
        <button type="button" className="button" onClick={() => void load()}>
          Try again
        </button>
      </div>
    ) : (
      <TableSkeleton />
    );
  }

  const warnings = report.checks.filter((check) => check.state === 'warn').length;
  const protectedCount = report.checks.length - warnings;
  return (
    <section aria-labelledby="report-title">
      <div className={styles.bar}>
        <h2 id="report-title">
          {warnings === 0
            ? 'Nothing needs attention'
            : `${warnings} of ${report.checks.length} need attention before going public`}
        </h2>
        <div className={styles.actions}>
          <span className="badge">{report.environment}</span>
          <button type="button" className="button compact" disabled={loading} onClick={() => void load()}>
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>
      <p className={`muted ${styles.lead}`}>
        Read from the running server. {count(protectedCount)} protected, {count(warnings)} needing attention. Secret
        values are never shown.
      </p>
      {failed && (
        <p className={styles.error} role="alert">
          Could not refresh the report. Showing the previous snapshot.
        </p>
      )}
      <Legend
        title="Status"
        items={[
          { swatch: 'ok', label: 'Protected' },
          { swatch: 'pending', label: 'Needs attention' },
        ]}
      />
      <ul className={styles.checks}>
        {report.checks.map((check) => (
          <li key={check.id} data-state={check.state}>
            <div>
              <h3>{check.title}</h3>
              <p className={styles.state}>{check.state === 'ok' ? 'Protected' : 'Needs attention'}</p>
            </div>
            <div className={styles.body}>
              <p>{check.now}</p>
              <p className="muted">{check.how}</p>
              {check.action && <p className={styles.action}>{check.action}</p>}
              <code>{check.file}</code>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
