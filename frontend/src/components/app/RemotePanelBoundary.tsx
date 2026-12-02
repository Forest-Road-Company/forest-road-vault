"use client";

import {Component, type ReactNode} from "react";

type Props = {
  label: string;
  onError?: () => void;
  children: ReactNode;
};

type State = {
  hasError: boolean;
};

/**
 * Isolates optional dynamically-imported remote chain panels (Base, BNB Chain, Solana) so a
 * chunk-load or runtime render fault cannot crash or wedge the core Ethereum card (`CRV-WEB-24`).
 */
export class RemotePanelBoundary extends Component<Props, State> {
  state: State = {hasError: false};

  static getDerivedStateFromError(): State {
    return {hasError: true};
  }

  componentDidCatch(): void {
    this.props.onError?.();
  }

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
            onClick={() => this.setState({hasError: false})}
            className="mt-3 min-h-9 rounded-pill border border-line-strong px-3.5 py-1.5 text-[12px] font-medium text-ink"
          >
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
