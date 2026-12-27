import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Link } from 'react-router';

type Props = { children: ReactNode; resetKey?: string };
type State = { error: Error | null };

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidUpdate(prevProps: Props) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[RushLock UI] Unhandled render error:', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="page">
        <title>Something went wrong | RushLock</title>
        <div className="panel" style={{ padding: '1.5rem', maxWidth: '40rem', display: 'grid', gap: '0.875rem' }}>
          <h1>Something went wrong</h1>
          <p className="muted">
            This view hit an unexpected error. Live data polling is still running and you can retry or go back to
            Operations.
          </p>
          <code style={{ color: 'var(--bad-text)', overflowWrap: 'anywhere' }}>{this.state.error.message}</code>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', marginTop: '0.25rem' }}>
            <button type="button" className="button primary" onClick={() => this.setState({ error: null })}>
              Try again
            </button>
            <Link to="/operations" className="button" onClick={() => this.setState({ error: null })}>
              Go to Operations
            </Link>
          </div>
        </div>
      </div>
    );
  }
}

