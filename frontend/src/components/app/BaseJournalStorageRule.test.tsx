import fs from "node:fs";
import path from "node:path";
import {act, cleanup, fireEvent, render, renderHook, screen, waitFor} from "@testing-library/react";
import type {Address, Hex} from "viem";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

/**
 * The panel side of the journal's storage rule (see baseJournal.ts): a new Base burn or OFT send is
 * refused before the wallet opens while the journal cannot be written, and a save that fails after
 * a broadcast is shown to the user with the transaction hash.
 */
const walletMock = vi.hoisted(() => ({
  sendBaseCall: vi.fn(),
  simulateBaseCall: vi.fn(async () => "0x" as Hex),
  assertBaseWallet: vi.fn(async () => undefined),
  waitBaseReceipt: vi.fn(async () => "success" as const),
}));

vi.mock("@/lib/baseWallet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/baseWallet")>();
  return {...actual, ...walletMock};
});
vi.mock("@/lib/rpcAlignment", () => ({probeRpcAlignment: vi.fn(async () => ({aligned: true}))}));

import {BaseJournalUnsavedNotice} from "./BaseJournalUnsavedNotice";
import {useBaseWriteFlow} from "./useBaseWriteFlow";
import {
  BASE_JOURNAL_UNAVAILABLE_MESSAGE,
  assertBaseJournalWritable,
  dismissBaseJournalUnsaved,
  listBaseJournalUnsaved,
  loadBaseBuyRecords,
  saveBaseBuyRecord,
  saveBaseRedeemRecord,
  type BaseBuyJournalRecord,
} from "@/lib/baseJournal";

const ACCOUNT = "0x1111111111111111111111111111111111111111" as Address;
const COMPOSER = "0x2222222222222222222222222222222222222222" as Address;
const BURN = `0x${"b1".repeat(32)}` as Hex;
const SEND = `0x${"5e".repeat(32)}` as Hex;

const burnRecord = (txHash: Hex): BaseBuyJournalRecord => ({
  txHash,
  account: ACCOUNT,
  route: "stake",
  composer: COMPOSER,
  amountUsdc: "1000000",
  expectedBaseShares18: "990000000000000000000",
  returnNativeFeeWei: "1000000000000000",
  deadline: "1700003600",
  finality: "standard",
  createdAt: 1_700_000_000_000,
});

const storageState = {failSet: false};

beforeEach(() => {
  storageState.failSet = false;
  const values = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      clear: () => values.clear(),
      getItem: (key: string) => values.get(key) ?? null,
      key: (index: number) => [...values.keys()][index] ?? null,
      get length() {
        return values.size;
      },
      removeItem: (key: string) => values.delete(key),
      setItem: (key: string, value: string) => {
        if (storageState.failSet) throw new DOMException("Quota exceeded", "QuotaExceededError");
        values.set(key, value);
      },
    },
  });
  walletMock.sendBaseCall.mockReset();
  walletMock.sendBaseCall.mockImplementation(
    async (_provider: unknown, _account: unknown, _call: unknown, beforeSend: () => void) => {
      beforeSend();
      return BURN;
    },
  );
});

afterEach(() => {
  cleanup();
  dismissBaseJournalUnsaved();
});

describe("a Base transfer is not started while its journal cannot be written", () => {
  const runBurn = async (onSubmitted: (hash: Hex) => void) => {
    const {result} = renderHook(() => useBaseWriteFlow(ACCOUNT, 8453));
    let returned: Hex | null = null;
    await act(async () => {
      returned = await result.current.run({
        call: {to: COMPOSER, data: "0x1234", value: 0n},
        account: ACCOUNT,
        provider: {request: vi.fn()} as never,
        assertBeforeWallet: () => assertBaseJournalWritable("buy", ACCOUNT),
        onSubmitted,
      });
    });
    return {returned, status: result.current.status};
  };

  it("never reaches the wallet, and says why, when site storage is full", async () => {
    storageState.failSet = true;
    const onSubmitted = vi.fn();
    const {returned, status} = await runBurn(onSubmitted);
    expect(returned).toBeNull();
    expect(walletMock.sendBaseCall).not.toHaveBeenCalled();
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(status).toEqual({phase: "error", message: BASE_JOURNAL_UNAVAILABLE_MESSAGE});
  });

  it("re-checks at the wallet handoff, so storage that fills during simulation still stops the send", async () => {
    const onSubmitted = vi.fn();
    walletMock.sendBaseCall.mockImplementation(
      async (_provider: unknown, _account: unknown, _call: unknown, beforeSend: () => void) => {
        storageState.failSet = true;
        beforeSend();
        return BURN;
      },
    );
    const {returned, status} = await runBurn(onSubmitted);
    expect(returned).toBeNull();
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(status).toEqual({phase: "error", message: BASE_JOURNAL_UNAVAILABLE_MESSAGE});
  });

  it("sends and records the burn when storage works", async () => {
    const {returned} = await runBurn((hash) => {
      saveBaseBuyRecord(burnRecord(hash));
    });
    expect(returned).toBe(BURN);
    expect(walletMock.sendBaseCall).toHaveBeenCalledTimes(1);
    expect(loadBaseBuyRecords(ACCOUNT).map((r) => r.txHash)).toEqual([BURN]);
    expect(listBaseJournalUnsaved(ACCOUNT)).toEqual([]);
  });

  it.each([
    ["BaseBuyPanel.tsx", "buy", "} else if (activeCctp) {", 'label: "Approve USDC for CCTP V2"', "onSubmitted: persistBurn"],
    [
      "BaseRedeemPanel.tsx",
      "redeem",
      "} else if (activeRedeem && smart.input) {",
      'label: "Base 1:1 queue redeem"',
      "onSubmitted: persistRedeem",
    ],
  ])(
    "%s checks the journal before its first wallet request and again in the final guard of the journaled send",
    (file, kind, branchStart, firstWalletRequest, submitHook) => {
      const source = fs.readFileSync(path.resolve(process.cwd(), "src/components/app", file), "utf8");
      const check = `assertBaseJournalWritable("${kind}", account);`;
      expect(source.split(check)).toHaveLength(3);
      for (const anchor of [branchStart, firstWalletRequest, submitHook]) expect(source.split(anchor)).toHaveLength(2);
      const branch = source.indexOf(branchStart);
      const firstCheck = source.indexOf(check);
      const walletRequest = source.indexOf(firstWalletRequest);
      const submit = source.indexOf(submitHook);
      // The first check is inside the journaled branch and ahead of the first thing the wallet is asked.
      expect(firstCheck).toBeGreaterThan(branch);
      expect(firstCheck).toBeLessThan(walletRequest);
      // The second check is inside the assertBeforeWallet of the one call that journals its hash.
      const guardStart = source.lastIndexOf("assertBeforeWallet: () => {", submit);
      expect(guardStart).toBeGreaterThan(walletRequest - 1);
      const guard = source.slice(guardStart, submit);
      expect(guard).toContain(check);
      expect(guard.split("assertBeforeWallet")).toHaveLength(2);
      expect(source.lastIndexOf(check)).toBeGreaterThan(guardStart);
    },
  );
});

describe("a save that fails after a broadcast is shown with its hash", () => {
  it("shows the burn hash, clears when the save later succeeds, and can be dismissed", async () => {
    render(<BaseJournalUnsavedNotice owner={ACCOUNT} kind="buy" />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    storageState.failSet = true;
    act(() => {
      saveBaseBuyRecord(burnRecord(BURN));
      saveBaseRedeemRecord({
        txHash: SEND,
        account: ACCOUNT,
        amount: "5000000000000000000",
        floor: "4900000",
        cctpMode: "standard",
        composer: COMPOSER,
        createdAt: 1_700_000_000_000,
      });
    });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(BURN);
    expect(alert).toHaveTextContent(/could not save the record of this transfer/i);
    expect(alert).toHaveTextContent(/paste the hash into the Base burn field/i);
    // The redemption's notice belongs to the redeem panel, not this one.
    expect(alert).not.toHaveTextContent(SEND);

    storageState.failSet = false;
    act(() => {
      saveBaseBuyRecord(burnRecord(BURN));
    });
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());

    storageState.failSet = true;
    act(() => {
      saveBaseBuyRecord(burnRecord(BURN));
    });
    fireEvent.click(await screen.findByRole("button", {name: /I have copied it/i}));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(listBaseJournalUnsaved(ACCOUNT).map((entry) => entry.kind)).toEqual(["redeem"]);
  });

  it("shows a redemption's hash in the redeem panel's notice", async () => {
    storageState.failSet = true;
    saveBaseRedeemRecord({
      txHash: SEND,
      account: ACCOUNT,
      amount: "5000000000000000000",
      floor: "4900000",
      cctpMode: "standard",
      composer: COMPOSER,
      createdAt: 1_700_000_000_000,
    });
    render(<BaseJournalUnsavedNotice owner={ACCOUNT} kind="redeem" />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(SEND);
    expect(alert).toHaveTextContent(/Ethereum settlement transaction hash/i);
  });
});
