"use client";

import {Component, Fragment, type ComponentType, type ReactNode} from "react";

/**
 * Wraps a `next/dynamic` (or `React.lazy`) factory so `RemotePanelBoundary`'s Retry button
 * creates a fresh lazy wrapper and genuinely re-invokes `import()` instead of re-throwing
 * a cached rejected chunk Promise (`CRV-FC2-10`).
 */
export function createRetryableDynamic<P>(
  factory: () => ComponentType<P>,
): {
  Panel: ComponentType<P>;
  reset: () => void;
} {
  let Current: ComponentType<P> = factory();
  const reset = () => {
    Current = factory();
  };
  function RetryablePanel(props: P) {
    const Comp = Current as ComponentType<Record<string, unknown>>;
    return <Comp {...(props as Record<string, unknown>)} />;
  }
  return {Panel: RetryablePanel as ComponentType<P>, reset};
}

type Props = {
  label: string;
  onError?: () => void;
  onRetry?: () => void;
  children: ReactNode;
};

type State = {
  hasError: boolean;
  retryKey: number;
};

/**
 * Isolates optional dynamically-imported remote chain panels (Base, BNB Chain, Solana) so a
 * chunk-load or runtime render fault cannot crash or wedge the core Ethereum card (`CRV-WEB-24`, `CRV-FC-14`).
 */
export class RemotePanelBoundary extends Component<Props, State> {
  state: State = {hasError: false, retryKey: 0};

  static getDerivedStateFromError(): Partial<State> {
    return {hasError: true};
  }

  componentDidCatch(): void {
    this.props.onError?.();
  }

  private handleRetry = (): void => {
    this.props.onRetry?.();
    this.setState((prev) => ({hasError: false, retryKey: prev.retryKey + 1}));
  };

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div role="alert" className="mt-4 rounded-card border border-warn/40 bg-warn/10 p-4 text-[12.5px] leading-relaxed text-ink">
          <p className="font-medium">{this.props.label} temporarily unavailable.</p>
          <p className="mt-1 text-ink-muted">
            Switch back to Ethereum or retry loading this network panel.
          </p>
          <button
            type="button"
            onClick={this.handleRetry}
            className="mt-3 min-h-9 rounded-pill border border-line-strong px-3.5 py-1.5 text-[12px] font-medium text-ink"
          >
            Retry
          </button>
        </div>
      );
    }
    return <Fragment key={this.state.retryKey}>{this.props.children}</Fragment>;
  }
}
