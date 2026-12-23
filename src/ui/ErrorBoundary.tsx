import { Component, type ReactNode } from 'react';

/** A page that cannot be drawn says so and offers a way back; the rest of the window keeps working. */
export class ErrorBoundary extends Component<
  { children: ReactNode; /** Another page or chat tries again by itself. */ resetKey?: string; whole?: boolean },
  { error?: Error }
> {
  override state: { error?: Error } = {};
  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }
  override componentDidUpdate(previous: { resetKey?: string }) {
    if (this.state.error && previous.resetKey !== this.props.resetKey) this.setState({ error: undefined });
  }
  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="page-error" role="alert">
        <h1>这一页显示不出来</h1>
        <p>对话和任务都还在，正在跑的任务不受影响。</p>
        <pre translate="no">{error.message}</pre>
        <div>
          {!this.props.whole && (
            <button type="button" className="button primary" onClick={() => this.setState({ error: undefined })}>
              再试一次
            </button>
          )}
          <button type="button" className="button" onClick={() => window.location.reload()}>
            重新载入窗口
          </button>
        </div>
      </div>
    );
  }
}
