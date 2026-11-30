import {act, fireEvent, render, screen, waitFor, within} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

type Listener = (payload: {type: string; data?: unknown}) => void;
function emitter() {
  const listeners = new Set<Listener>();
  return {
    on: (_event: string, fn: Listener) => void listeners.add(fn),
    off: (_event: string, fn: Listener) => void listeners.delete(fn),
    emit: (payload: {type: string; data?: unknown}) => listeners.forEach((fn) => fn(payload)),
    count: () => listeners.size,
  };
}

const harness = vi.hoisted(() => ({
  connectors: [] as unknown[],
  address: undefined as `0x${string}` | undefined,
  isConnected: false,
  accountStatus: "disconnected" as "disconnected" | "reconnecting" | "connecting" | "connected",
  connectAsync: vi.fn(),
  disconnect: vi.fn(),
  disconnectAsync: vi.fn(async () => undefined),
  getProvider: vi.fn(async () => undefined as unknown),
}));

vi.mock("wagmi", () => ({
  useAccount: () => ({address: harness.address, isConnected: harness.isConnected, status: harness.accountStatus}),
  useConnect: () => ({connectAsync: harness.connectAsync}),
  useConnectors: () => harness.connectors,
  useDisconnect: () => ({disconnect: harness.disconnect, disconnectAsync: harness.disconnectAsync}),
}));

/** A connection request the test settles by hand, as a slow wallet would. */
function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}
const rejected = (name: string) => Object.assign(new Error("Request rejected"), {name});

import {ConnectControl} from "./ConnectControl";
import {getConnectLock, resetConnectLock} from "@/lib/connectLock";

const ICON = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=";
const injected = {id: "injected", name: "Injected", uid: "u-injected", emitter: emitter(), getProvider: harness.getProvider};
const walletConnect = {id: "walletConnect", name: "WalletConnect", uid: "u-wc", emitter: emitter(), getProvider: harness.getProvider};
const rabby = {id: "io.rabby", name: "Rabby Wallet", icon: ICON, uid: "u-rabby", emitter: emitter(), getProvider: harness.getProvider};
const alpha = {id: "com.alpha", name: "Alpha Wallet", icon: ICON, uid: "u-alpha", emitter: emitter(), getProvider: harness.getProvider};
const beta = {id: "com.beta", name: "Beta Wallet", icon: ICON, uid: "u-beta", emitter: emitter(), getProvider: harness.getProvider};

beforeEach(() => {
  resetConnectLock();
  harness.address = undefined;
  harness.isConnected = false;
  harness.accountStatus = "disconnected";
  harness.connectAsync.mockReset();
  harness.connectAsync.mockImplementation(() => new Promise(() => undefined));
  harness.disconnect.mockReset();
  harness.disconnectAsync.mockReset();
  harness.disconnectAsync.mockImplementation(async () => undefined);
  harness.getProvider.mockReset();
  harness.getProvider.mockImplementation(async () => undefined);
});
afterEach(() => {
  delete (window as {ethereum?: unknown}).ethereum;
  resetConnectLock();
});

/** Renders after the post-mount check of window.ethereum has run. */
async function mount(ui = <ConnectControl />) {
  const view = render(ui);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  return view;
}

describe("ConnectControl chooser", () => {
  it("on a phone with no injected provider, WalletConnect is the only choice and opens at once", async () => {
    harness.connectors = [injected, walletConnect];
    await mount();
    fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
    await waitFor(() => expect(harness.connectAsync).toHaveBeenCalledWith({connector: walletConnect}));
    expect(screen.queryByText(/Injected/)).not.toBeInTheDocument();
    expect(await screen.findByRole("status")).toHaveTextContent("Opening WalletConnect…");
  });

  it("offers the page's own provider as 'Browser wallet' beside WalletConnect, and never says 'Injected'", async () => {
    (window as {ethereum?: unknown}).ethereum = {request: vi.fn()};
    harness.connectors = [injected, walletConnect];
    await mount();
    const trigger = screen.getByRole("button", {name: "Connect wallet"});
    expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", {name: "Choose a wallet"});
    expect(dialog).toHaveTextContent("Browser wallet");
    expect(dialog).toHaveTextContent("WalletConnect");
    expect(dialog).toHaveTextContent("Mobile wallet or QR code");
    expect(dialog).not.toHaveTextContent(/injected/i);
    // Focus moves into the chooser, and opening it starts the WalletConnect provider.
    await waitFor(() => expect(screen.getByRole("button", {name: /Browser wallet/})).toHaveFocus());
    expect(harness.getProvider).toHaveBeenCalled();
  });

  it("lists discovered wallets by name with their own icon", async () => {
    harness.connectors = [injected, rabby, walletConnect];
    await mount();
    fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
    const option = screen.getByRole("button", {name: /Rabby Wallet/});
    expect(option.querySelector("img")).toHaveAttribute("src", ICON);
    expect(screen.queryByText("Browser wallet")).not.toBeInTheDocument();
  });

  it("closes with the close button, Cancel or Escape, returning focus to the trigger", async () => {
    (window as {ethereum?: unknown}).ethereum = {};
    harness.connectors = [injected, walletConnect];
    await mount();
    fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
    fireEvent.click(screen.getByRole("button", {name: "Close the wallet chooser"}));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Connect wallet"})).toHaveFocus());

    fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
    fireEvent.click(screen.getByRole("button", {name: "Cancel"}));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
    fireEvent.keyDown(document, {key: "Escape"});
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Connect wallet"})).toHaveFocus());
    expect(harness.connectAsync).not.toHaveBeenCalled();
  });

  it("starts WalletConnect only when the chooser opens, not when the button is pointed at or focused", async () => {
    (window as {ethereum?: unknown}).ethereum = {};
    harness.connectors = [injected, walletConnect];
    await mount();
    const trigger = screen.getByRole("button", {name: "Connect wallet"});
    fireEvent.pointerEnter(trigger);
    fireEvent.focus(trigger);
    expect(harness.getProvider).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    expect(harness.getProvider).toHaveBeenCalledTimes(1);
  });
});

describe("ConnectControl while a request is open", () => {
  it("says what it waits for, offers no Cancel, and moves focus to that status", async () => {
    harness.connectors = [injected, rabby, walletConnect];
    await mount();
    fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
    fireEvent.click(screen.getByRole("button", {name: /Rabby Wallet/}));
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("Waiting for Rabby Wallet. Approve or reject the request in your wallet.");
    expect(status).toHaveAttribute("tabindex", "-1");
    await waitFor(() => expect(status).toHaveFocus());
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("suggests where to look when a browser wallet stays quiet", async () => {
    vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
    try {
      harness.connectors = [injected, rabby, walletConnect];
      render(<ConnectControl />);
      act(() => vi.advanceTimersByTime(5));
      fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
      fireEvent.click(screen.getByRole("button", {name: /Rabby Wallet/}));
      await act(async () => vi.advanceTimersByTime(8_000));
      expect(screen.getByRole("status")).toHaveTextContent(
        "Waiting for Rabby Wallet. Approve or reject the request in your wallet. Nothing showing? Open your wallet and reject the request there, then choose again.",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("says when WalletConnect's QR code is up, and when its relay is slow", async () => {
    vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
    try {
      harness.connectors = [injected, walletConnect];
      render(<ConnectControl />);
      act(() => vi.advanceTimersByTime(5));
      fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
      await act(async () => undefined);
      expect(screen.getByRole("status")).toHaveTextContent("Opening WalletConnect…");
      act(() => vi.advanceTimersByTime(5_000));
      expect(screen.getByRole("status")).toHaveTextContent(/^Still reaching the WalletConnect relay/);
      act(() => walletConnect.emitter.emit({type: "display_uri", data: "wc:abc"}));
      expect(screen.getByRole("status")).toHaveTextContent(/^Scan the QR code with your phone's wallet/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the open request on every button, so a second wallet cannot be chosen, even after the first button unmounts", async () => {
    harness.connectors = [injected, alpha, beta, walletConnect];
    const request = deferred();
    harness.connectAsync.mockImplementationOnce(() => request.promise);
    const first = await mount(
      <div data-testid="first">
        <ConnectControl />
      </div>,
    );
    await mount(
      <div data-testid="second">
        <ConnectControl />
      </div>,
    );
    const inFirst = within(screen.getByTestId("first"));
    const inSecond = within(screen.getByTestId("second"));
    fireEvent.click(inFirst.getByRole("button", {name: "Connect wallet"}));
    fireEvent.click(inFirst.getByRole("button", {name: /Alpha Wallet/}));
    expect(await inSecond.findByRole("status")).toHaveTextContent("Waiting for Alpha Wallet.");
    expect(inSecond.queryByRole("button")).not.toBeInTheDocument();

    // A client-side navigation unmounts the button that started the request; the lock stays.
    first.unmount();
    expect(getConnectLock()).not.toBeNull();
    expect(inSecond.getByRole("status")).toHaveTextContent("Waiting for Alpha Wallet.");
    expect(harness.connectAsync).toHaveBeenCalledTimes(1);

    // The request settles after its button is gone: the lock clears and the page offers wallets again.
    await act(async () => request.resolve({accounts: ["0xa1"], chainId: 11155111}));
    expect(getConnectLock()).toBeNull();
    expect(inSecond.getByRole("button", {name: "Connect wallet"})).toBeInTheDocument();
    expect(harness.disconnect).not.toHaveBeenCalled();
  });

  it("follows the review's ordering: with A open, B cannot be chosen, and A's approval stands", async () => {
    harness.connectors = [injected, alpha, beta, walletConnect];
    const requestA = deferred();
    harness.connectAsync.mockImplementationOnce(() => requestA.promise);
    await mount();
    fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
    fireEvent.click(screen.getByRole("button", {name: /Alpha Wallet/}));
    expect(await screen.findByRole("status")).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: /Beta Wallet/})).not.toBeInTheDocument();
    expect(screen.queryByRole("button", {name: "Connect wallet"})).not.toBeInTheDocument();
    await act(async () => requestA.resolve({accounts: ["0xa1"], chainId: 11155111}));
    expect(harness.connectAsync).toHaveBeenCalledTimes(1);
    expect(harness.connectAsync).toHaveBeenCalledWith({connector: alpha});
    expect(harness.disconnect).not.toHaveBeenCalled();
  });

  it("clears on a refusal and says so", async () => {
    harness.connectors = [injected, rabby, walletConnect];
    const request = deferred();
    harness.connectAsync.mockImplementationOnce(() => request.promise);
    await mount();
    fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
    fireEvent.click(screen.getByRole("button", {name: /Rabby Wallet/}));
    await act(async () => request.reject(rejected("UserRejectedRequestError")));
    expect(getConnectLock()).toBeNull();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("The connection was not approved.");
    expect(screen.getByRole("button", {name: "Connect wallet"})).toBeInTheDocument();
  });

  it("clears when WalletConnect's own modal is closed, without calling that a failure", async () => {
    harness.connectors = [injected, walletConnect];
    const request = deferred();
    harness.connectAsync.mockImplementationOnce(() => request.promise);
    await mount();
    fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
    expect(await screen.findByRole("status")).toHaveTextContent("Opening WalletConnect…");
    // wagmi rejects with UserRejectedRequestError when the provider's modal is closed.
    await act(async () => request.reject(rejected("UserRejectedRequestError")));
    expect(getConnectLock()).toBeNull();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Connect wallet"})).toBeInTheDocument();
  });

  it("recovers automatically from ConnectorAlreadyConnectedError by clearing the stale session and retrying once", async () => {
    harness.connectors = [injected, rabby, walletConnect];
    const alreadyConnected = Object.assign(new Error("Connector already connected."), {
      name: "ConnectorAlreadyConnectedError",
    });
    harness.connectAsync
      .mockRejectedValueOnce(alreadyConnected)
      .mockResolvedValueOnce({accounts: ["0xa1"], chainId: 1});
    await mount();
    fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
    fireEvent.click(screen.getByRole("button", {name: /Rabby Wallet/}));
    await waitFor(() => expect(harness.connectAsync).toHaveBeenCalledTimes(2));
    expect(harness.disconnectAsync).toHaveBeenCalledWith({connector: rabby});
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows an actionable message instead of raw error text if ConnectorAlreadyConnectedError persists after retry", async () => {
    harness.connectors = [injected, rabby, walletConnect];
    const alreadyConnected = Object.assign(new Error("Connector already connected."), {
      name: "ConnectorAlreadyConnectedError",
    });
    harness.connectAsync.mockRejectedValue(alreadyConnected);
    await mount();
    fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
    fireEvent.click(screen.getByRole("button", {name: /Rabby Wallet/}));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /already connected in another session state/i,
    );
  });

  it("fails loudly without blind retry if disconnectAsync throws during ConnectorAlreadyConnectedError recovery", async () => {
    harness.connectors = [injected, rabby, walletConnect];
    const alreadyConnected = Object.assign(new Error("Connector already connected."), {
      name: "ConnectorAlreadyConnectedError",
    });
    harness.connectAsync.mockRejectedValueOnce(alreadyConnected);
    harness.disconnectAsync.mockRejectedValueOnce(new Error("disconnect failed"));
    await mount();
    fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
    fireEvent.click(screen.getByRole("button", {name: /Rabby Wallet/}));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /already connected in another session state/i,
    );
    expect(harness.connectAsync).toHaveBeenCalledTimes(1);
  });

  it("does not fire a stray connectAsync if the connect lock expired while disconnectAsync hung", async () => {
    vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
    try {
      harness.connectors = [injected, rabby, walletConnect];
      const alreadyConnected = Object.assign(new Error("Connector already connected."), {
        name: "ConnectorAlreadyConnectedError",
      });
      const hungDisconnect = deferred();
      harness.connectAsync.mockRejectedValueOnce(alreadyConnected);
      harness.disconnectAsync.mockImplementationOnce(() => hungDisconnect.promise as Promise<undefined>);
      render(<ConnectControl />);
      act(() => vi.advanceTimersByTime(5));
      fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
      fireEvent.click(screen.getByRole("button", {name: /Rabby Wallet/}));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(harness.disconnectAsync).toHaveBeenCalledTimes(1);
      // Lock times out after 60s before disconnect finishes.
      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(getConnectLock()).toBeNull();
      await act(async () => { hungDisconnect.resolve(undefined); await Promise.resolve(); });
      expect(harness.connectAsync).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a bounded reconnecting status while wagmi auto-reconnects (status='connecting' or 'reconnecting' without address) and offers a Choose wallet escape hatch after 5s", async () => {
    vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
    try {
      harness.accountStatus = "connecting";
      harness.connectors = [injected, rabby, walletConnect];
      render(<ConnectControl />);
      act(() => vi.advanceTimersByTime(5));
      expect(screen.getByRole("status")).toHaveTextContent("Reconnecting wallet…");
      expect(screen.queryByRole("button", {name: "Connect wallet"})).not.toBeInTheDocument();
      expect(screen.queryByRole("button", {name: "Choose wallet"})).not.toBeInTheDocument();
      act(() => vi.advanceTimersByTime(5_000));
      const escape = screen.getByRole("button", {name: "Choose wallet"});
      fireEvent.click(escape);
      expect(screen.getByRole("button", {name: "Connect wallet"})).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders the connected account pill rather than a spinner when wagmi reports status='reconnecting' with a cached address", async () => {
    harness.accountStatus = "reconnecting";
    harness.isConnected = true;
    harness.address = "0x1111111111111111111111111111111111111111";
    harness.connectors = [injected, rabby, walletConnect];
    await mount();
    expect(screen.getByRole("button", {name: "Disconnect"})).toBeInTheDocument();
    expect(screen.queryByText("Reconnecting wallet…")).not.toBeInTheDocument();
  });

  it("keeps connectError visible after escaping a stuck reconnect and never regresses a 60s manual lock timeout into 'Reconnecting wallet…'", async () => {
    vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
    try {
      // 1. Stuck reconnect -> escape after 5s -> manual Rabby connect fails with disconnect throw while status stays "reconnecting".
      harness.accountStatus = "reconnecting";
      harness.connectors = [injected, rabby, walletConnect];
      const alreadyConnected = Object.assign(new Error("Connector already connected."), {
        name: "ConnectorAlreadyConnectedError",
      });
      harness.connectAsync.mockRejectedValueOnce(alreadyConnected);
      harness.disconnectAsync.mockRejectedValueOnce(new Error("disconnect failed"));
      const view = render(<ConnectControl />);
      act(() => vi.advanceTimersByTime(5));
      act(() => vi.advanceTimersByTime(5_000));
      fireEvent.click(screen.getByRole("button", {name: "Choose wallet"}));
      fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
      fireEvent.click(screen.getByRole("button", {name: /Rabby Wallet/}));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(screen.getByRole("alert")).toHaveTextContent(/already connected in another session state/i);
      expect(screen.queryByText("Reconnecting wallet…")).not.toBeInTheDocument();
      view.unmount();

      // 2. Normal manual connect sets wagmi status="connecting"; 60s lock timeout returns to Connect wallet (not Reconnecting spinner).
      resetConnectLock();
      harness.accountStatus = "disconnected";
      const hung = deferred();
      harness.connectAsync.mockImplementationOnce(() => {
        harness.accountStatus = "connecting";
        return hung.promise;
      });
      const second = render(<ConnectControl />);
      act(() => vi.advanceTimersByTime(5));
      fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
      fireEvent.click(screen.getByRole("button", {name: /Rabby Wallet/}));
      await act(async () => { await Promise.resolve(); });
      second.rerender(<ConnectControl />);
      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(screen.getByRole("button", {name: "Connect wallet"})).toBeInTheDocument();
      expect(screen.queryByText("Reconnecting wallet…")).not.toBeInTheDocument();

      // Starting request #2 supersedes hung request #1; when #1 rejects later it must not plant a stale alert.
      const secondReq = deferred();
      harness.connectAsync.mockImplementationOnce(() => secondReq.promise);
      fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
      fireEvent.click(screen.getByRole("button", {name: /Rabby Wallet/}));
      await act(async () => {
        hung.reject(new Error("stale failure"));
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        secondReq.resolve({accounts: ["0xa1"], chainId: 1});
        await Promise.resolve();
      });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      second.unmount();

      // 3. Two buttons on the same page: Button A hits 60s lock timeout while status="connecting",
      //    Button B must also return straight to "Connect wallet" (not "Reconnecting wallet…"), and
      //    Button A's superseded request #1 rejecting after Button B starts request #2 must not alert.
      resetConnectLock();
      harness.accountStatus = "disconnected";
      const reqA = deferred();
      const reqB = deferred();
      harness.connectAsync
        .mockImplementationOnce(() => {
          harness.accountStatus = "connecting";
          return reqA.promise;
        })
        .mockImplementationOnce(() => reqB.promise);
      const pair = render(
        <div>
          <div data-testid="btn-a"><ConnectControl /></div>
          <div data-testid="btn-b"><ConnectControl /></div>
        </div>,
      );
      act(() => vi.advanceTimersByTime(5));
      const inA = within(screen.getByTestId("btn-a"));
      const inB = within(screen.getByTestId("btn-b"));
      fireEvent.click(inA.getByRole("button", {name: "Connect wallet"}));
      fireEvent.click(inA.getByRole("button", {name: /Rabby Wallet/}));
      await act(async () => { await Promise.resolve(); });
      pair.rerender(
        <div>
          <div data-testid="btn-a"><ConnectControl /></div>
          <div data-testid="btn-b"><ConnectControl /></div>
        </div>,
      );
      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(inA.getByRole("button", {name: "Connect wallet"})).toBeInTheDocument();
      expect(inB.getByRole("button", {name: "Connect wallet"})).toBeInTheDocument();
      expect(screen.queryByText("Reconnecting wallet…")).not.toBeInTheDocument();

      // Button B starts request #2, then stale request #1 rejects, then #2 finishes cleanly.
      fireEvent.click(inB.getByRole("button", {name: "Connect wallet"}));
      fireEvent.click(inB.getByRole("button", {name: /Rabby Wallet/}));
      await act(async () => {
        reqA.reject(new Error("stale failure from button A"));
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        reqB.reject(rejected("UserRejectedRequestError"));
        await Promise.resolve();
      });
      expect(inA.queryByRole("alert")).not.toBeInTheDocument();
      expect(inB.getByRole("alert")).toHaveTextContent("The connection was not approved.");
      pair.unmount();

      // 4. Mid-recovery disconnectAsync transiently sets status="disconnected" then retry sets "connecting";
      //    bypassReconnect must stay true so a 60s expiry on retry never falls back to "Reconnecting wallet…".
      resetConnectLock();
      harness.accountStatus = "reconnecting";
      const retryHung = deferred();
      const disconnectStep = deferred();
      harness.connectAsync
        .mockRejectedValueOnce(alreadyConnected)
        .mockImplementationOnce(() => {
          harness.accountStatus = "connecting";
          return retryHung.promise;
        });
      harness.disconnectAsync.mockImplementationOnce(() => {
        harness.accountStatus = "disconnected";
        return disconnectStep.promise as Promise<undefined>;
      });
      const recoveryView = render(<ConnectControl />);
      act(() => vi.advanceTimersByTime(5));
      act(() => vi.advanceTimersByTime(5_000));
      fireEvent.click(screen.getByRole("button", {name: "Choose wallet"}));
      fireEvent.click(screen.getByRole("button", {name: "Connect wallet"}));
      fireEvent.click(screen.getByRole("button", {name: /Rabby Wallet/}));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      // Rerender while disconnectAsync has set status="disconnected" and lock is still held.
      recoveryView.rerender(<ConnectControl />);
      await act(async () => { disconnectStep.resolve(undefined); await Promise.resolve(); await Promise.resolve(); });
      recoveryView.rerender(<ConnectControl />);
      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(screen.getByRole("button", {name: "Connect wallet"})).toBeInTheDocument();
      expect(screen.queryByText("Reconnecting wallet…")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
