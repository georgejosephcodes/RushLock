import { useStore } from '../lib/store';
import { dismissToast, toasts } from '../lib/toast';
import { Icon } from './Icon';
import styles from './Toaster.module.css';

export function Toaster() {
  const items = useStore(toasts);
  return (
    <div className={styles.region} aria-live="polite" aria-atomic="false">
      {items.map((toast) => (
        <div key={toast.id} className={styles.toast} data-tone={toast.tone} role={toast.tone === 'bad' ? 'alert' : 'status'}>
          <span className={styles.dot} aria-hidden="true" />
          <p>{toast.message}</p>
          <button
            type="button"
            className={styles.close}
            aria-label="Dismiss notification"
            onClick={() => dismissToast(toast.id)}
          >
            <Icon name="cross" size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

