import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {encodeErrorResult, keccak256, type Address, type Hex, type PublicClient} from "viem";
import {BSC_MORPHO, BSC_ORACLE_ABI, bscMarketParams, bscMorphoMarketId, parseBscMorphoConfig} from "./bscMorphoMarket";
import {BscMarketNotCreated, readBscMorphoMarket} from "./bscMorphoMarketReader";
import {repaymentQuote, safeBorrowMaximum, safeCollateralMaximum} from "./morphoMarketActions";
import {validateAmount} from "./morphoMarketValidation";

const NOW = 1_795_000_000_000;
const ORACLE = "0x1000000000000000000000000000000000000001" as Address, FEED = "0x2000000000000000000000000000000000000002" as Address;
const ORACLE_CODE = "0x6011" as Hex, FEED_CODE = "0x6022" as Hex;
const WALLET = "0x9999999999999999999999999999999999999999" as Address;
const config = parseBscMorphoConfig({oracle: ORACLE, oracleCodeHash: keccak256(ORACLE_CODE), rateFeed: FEED, rateFeedCodeHash: keccak256(FEED_CODE),
  marketId: bscMorphoMarketId({oracle: ORACLE}), fromBlock: "100"});
const VALUE = 1_040_000_000_000_000_000n;
const T = BigInt(NOW / 1000);
/** A revert as the read route relays it: the oracle's own error bytes on the error chain (`bscBuyClient.bridgeRequest`). */
const revert = (errorName: string, args: readonly unknown[] = []) => Object.assign(new Error("BSC call reverted."), {code: 3, data: encodeErrorResult({abi: BSC_ORACLE_ABI, errorName: errorName as never, args: args as never})});
/** A transport failure: no revert data at all. */
const down = () => new Error("BSC read unavailable.");

function fakeClient(over: {chain?: number; headAge?: bigint; lastUpdate?: bigint; oracleParam?: Address; oracleCode?: Hex; feed?: [bigint, bigint, bigint, boolean];
  guardian?: boolean; price?: bigint | Error | (bigint | Error)[]; staleness?: bigint; reorg?: boolean} = {}) {
  const p = bscMarketParams(config);
  const head = {number: 1_000n, hash: `0x${"11".repeat(32)}` as Hex, timestamp: T - (over.headAge ?? 1n)};
  const reads = new Map<string, unknown>(Object.entries({
    [`${BSC_MORPHO.address}:idToMarketParams`]: {...p, oracle: over.oracleParam ?? p.oracle},
    [`${BSC_MORPHO.address}:market`]: [100_000n * 10n ** 18n, 100_000n * 10n ** 24n, 50_000n * 10n ** 18n, 50_000n * 10n ** 24n, over.lastUpdate ?? T - 60n, 0n],
    [`${BSC_MORPHO.address}:position`]: [0n, 1_000n * 10n ** 24n, 2_000n * 10n ** 18n],
    [`${p.loanToken}:decimals`]: 18, [`${p.collateralToken}:decimals`]: 18,
    [`${p.loanToken}:balanceOf`]: 5_000n * 10n ** 18n, [`${p.collateralToken}:balanceOf`]: 10n ** 18n,
    [`${p.loanToken}:allowance`]: 0n, [`${p.collateralToken}:allowance`]: 0n,
    [`${ORACLE}:feed`]: FEED, [`${ORACLE}:collateralToken`]: p.collateralToken, [`${ORACLE}:loanToken`]: p.loanToken, [`${ORACLE}:loanDecimals`]: 18,
    [`${ORACLE}:priceScale`]: 10n ** 18n, [`${ORACLE}:maxStaleness`]: over.staleness ?? 129_600n,
    [`${ORACLE}:price`]: over.price ?? VALUE * 10n ** 18n,
    [`${FEED}:latestRate`]: over.feed ?? [VALUE, T - 3_600n, T - 3_000n, true], [`${FEED}:guardianFrozen`]: over.guardian ?? false,
    [`${p.irm}:borrowRateView`]: 1_000_000_000n,
  }).map(([k, v]) => [k.toLowerCase(), v]));
  const client = {
    getChainId: async () => over.chain ?? 56,
    getBlock: async (a: {blockTag?: string; blockNumber?: bigint}) => a.blockNumber !== undefined && over.reorg ? {...head, hash: `0x${"ff".repeat(32)}`} : head,
    getCode: async ({address}: {address: Address}) => address.toLowerCase() === ORACLE.toLowerCase() ? over.oracleCode ?? ORACLE_CODE : address.toLowerCase() === FEED.toLowerCase() ? FEED_CODE : "0x",
    getBalance: async () => 10n ** 17n,
    priceReads: 0,
    readContract: async ({address, functionName}: {address: Address; functionName: string}) => {
      // A list of price answers is served in order, one per read, so a retry can be scripted.
      if (functionName === "price" && Array.isArray(over.price)) {const v = over.price[Math.min(client.priceReads++, over.price.length - 1)]; if (v instanceof Error) throw v; return v;}
      if (functionName === "price") client.priceReads++;
      const v = reads.get(`${address}:${functionName}`.toLowerCase());
      if (v === undefined) throw new Error(`unexpected ${functionName}`);
      if (v instanceof Error) throw v;
      return v;
    },
  };
  return client as unknown as PublicClient & {priceReads: number};
}
beforeEach(() => {vi.spyOn(Date, "now").mockReturnValue(NOW); vi.spyOn(performance, "now").mockReturnValue(0);});
afterEach(() => vi.restoreAllMocks());

describe("BNB Chain market read", () => {
  it("reads a live market: price, position values at 86% and the reviewed helpers on its 18-decimal tokens", async () => {
    const s = await readBscMorphoMarket(fakeClient(), config, WALLET);
    expect(s.oracle.status).toBe("live");
    expect(s.price).toBe(VALUE * 10n ** 18n);
    expect(s.lltv).toBe(BSC_MORPHO.lltv);
    const a = s.account!;
    expect(a.values.collateralValue).toBe(2_000n * VALUE);
    expect(a.values.liquidationDebt).toBe(2_000n * VALUE * 86n / 100n);
    expect(a.native).toBe(10n ** 17n);
    expect(repaymentQuote(s).required).toBeGreaterThan(a.values.borrowed);
    expect(safeBorrowMaximum(s)).toBeGreaterThan(0n);
    expect(safeCollateralMaximum(s)).toBeLessThan(a.position.collateral);
    expect(validateAmount("supply", 6_000n * 10n ** 18n, false, s, {loan: "USDT", collateral: "sUSDfr"})).toBe("Insufficient USDT in this wallet.");
  });
  it.each([
    ["guardian freeze", {guardian: true, price: revert("MorphoOracle_GuardianFrozen")}, "guardian-frozen"],
    ["source freeze", {feed: [VALUE, T - 60n, T - 30n, false] as [bigint, bigint, bigint, boolean], price: revert("MorphoOracle_Frozen", [T - 60n])}, "source-frozen"],
    ["no message yet", {feed: [0n, 0n, 0n, false] as [bigint, bigint, bigint, boolean], price: revert("MorphoOracle_Uninitialised")}, "uninitialised"],
    ["36 hours old", {feed: [VALUE, T - 129_601n - 1n, T - 129_000n, true] as [bigint, bigint, bigint, boolean], price: revert("MorphoOracle_Stale", [129_602n, 129_600n])}, "stale"],
  ] as const)("shows a %s plainly, prices nothing and still reads the position", async (_name, over, status) => {
    const s = await readBscMorphoMarket(fakeClient(over), config, WALLET);
    expect(s.oracle.status).toBe(status);
    expect(s.price).toBe(0n);
    expect(s.account!.position.collateral).toBe(2_000n * 10n ** 18n);
    expect(s.account!.values.ltvBps).toBeNull();
  });
  it("refuses an oracle that disagrees with its feed in either direction (Corrovera BP-W2-07)", async () => {
    // Live: a revert, or a different price, is refused.
    await expect(readBscMorphoMarket(fakeClient({price: revert("MorphoOracle_GuardianFrozen")}), config)).rejects.toThrow(/oracle could not be verified/);
    await expect(readBscMorphoMarket(fakeClient({price: 1n}), config)).rejects.toThrow(/oracle could not be verified/);
    // Frozen: an oracle that still prices is refused; the matching error is accepted; another error is refused.
    await expect(readBscMorphoMarket(fakeClient({guardian: true}), config)).rejects.toThrow(/oracle could not be verified/);
    await expect(readBscMorphoMarket(fakeClient({guardian: true, price: revert("MorphoOracle_GuardianFrozen")}), config)).resolves.toMatchObject({oracle: {status: "guardian-frozen"}, price: 0n});
    await expect(readBscMorphoMarket(fakeClient({guardian: true, price: revert("MorphoOracle_Uninitialised")}), config)).rejects.toThrow(/oracle could not be verified/);
    await expect(readBscMorphoMarket(fakeClient({guardian: true, price: Object.assign(new Error("x"), {data: "0xdeadbeef"})}), config)).rejects.toThrow(/oracle could not be verified/);
  });
  it("retries once when a non-live read carries no revert data, then accepts the derived state (AE-W-05)", async () => {
    const once = fakeClient({guardian: true, price: [down(), revert("MorphoOracle_GuardianFrozen")]});
    await expect(readBscMorphoMarket(once, config)).resolves.toMatchObject({oracle: {status: "guardian-frozen"}});
    expect(once.priceReads).toBe(2);
    const twice = fakeClient({guardian: true, price: [down(), down()]});
    await expect(readBscMorphoMarket(twice, config)).resolves.toMatchObject({oracle: {status: "guardian-frozen"}, price: 0n});
    expect(twice.priceReads).toBe(2);
    // A retry that prices is refused like the first read would have been.
    await expect(readBscMorphoMarket(fakeClient({guardian: true, price: [down(), VALUE * 10n ** 18n]}), config)).rejects.toThrow(/oracle could not be verified/);
    // A live state is never retried: a failed read refuses.
    const live = fakeClient({price: [down(), VALUE * 10n ** 18n]});
    await expect(readBscMorphoMarket(live, config)).rejects.toThrow(/oracle could not be verified/);
    expect(live.priceReads).toBe(1);
  });
  it("refuses changed oracle code, a different staleness limit, and a different market identity", async () => {
    await expect(readBscMorphoMarket(fakeClient({oracleCode: "0x6099"}), config)).rejects.toThrow(/could not be verified/);
    await expect(readBscMorphoMarket(fakeClient({staleness: 86_400n}), config)).rejects.toThrow(/could not be verified/);
    await expect(readBscMorphoMarket(fakeClient({oracleParam: FEED}), config)).rejects.toThrow(/identity differs/);
  });
  it("reports a market that has not been created yet distinctly", async () => {
    await expect(readBscMorphoMarket(fakeClient({lastUpdate: 0n}), config)).rejects.toBeInstanceOf(BscMarketNotCreated);
  });
  it("refuses another chain, a stale head and a reorganisation", async () => {
    await expect(readBscMorphoMarket(fakeClient({chain: 1}), config)).rejects.toThrow(/BNB Chain/);
    await expect(readBscMorphoMarket(fakeClient({headAge: 91n}), config)).rejects.toThrow(/unavailable/);
    await expect(readBscMorphoMarket(fakeClient({reorg: true}), config)).rejects.toThrow(/reorganized/);
  });

  it("deduplicates 5 getBlock calls down to 1 in poll mode and memoizes immutable oracle & feed code per client", async () => {
    const client = fakeClient();
    const getBlockSpy = vi.spyOn(client, "getBlock");
    const getCodeSpy = vi.spyOn(client, "getCode");
    const getChainIdSpy = vi.spyOn(client, "getChainId");

    await readBscMorphoMarket(client, config, WALLET, {verifyClosingHead: false});
    expect(getBlockSpy).toHaveBeenCalledTimes(1);
    expect(getCodeSpy).toHaveBeenCalledTimes(2);
    expect(getChainIdSpy).toHaveBeenCalledTimes(1);

    await readBscMorphoMarket(client, config, WALLET, {verifyClosingHead: false});
    expect(getBlockSpy).toHaveBeenCalledTimes(2);
    expect(getCodeSpy).toHaveBeenCalledTimes(2);
    expect(getChainIdSpy).toHaveBeenCalledTimes(1);
  });
});
