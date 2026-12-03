import type {Address, Hex} from "viem";
import {BASE_BRIDGE, baseAddress, baseRecipientWord, decodeBaseCctpHookData} from "@/lib/baseBridge";
import {
  BaseIrisAmbiguousError,
  BRIDGE_RESPONSE_HEADERS,
  basePostMethodNotAllowed,
  baseRouteGuard,
  checkBridgeRouteRateLimit,
  createBaseEthRpcClient,
  ensureBaseRpcChainId,
  fetchBaseIrisStatus,
  loadBaseBuyTrackingConfig,
  readBaseBlockNumber,
  readBaseCctpNonceUsed,
  readBaseEthBlockNumber,
  readEthCctpNonceUsed,
} from "@/lib/baseFeatures.server";
import {STARGATE_ABI} from "@/lib/bscBridge";
import {readBridgeBody} from "@/lib/bscBuy.server";
import {bridgeJson} from "@/lib/bscBuyQuote";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const ZERO_HASH = /^0x0{64}$/;

/**
 * Circle Iris V2 attestation lookup for a Base -> Ethereum CCTP V2 buy/mint burn
 * (domain 6 -> domain 0, targeting `BaseCctpBuyComposer` or `BaseCctpDepositComposer`).
 *
 * Uses `loadBaseBuyTrackingConfig()` so pausing new Base buys (`BASE_BUY_ENABLED=false`)
 * never strands in-flight Base CCTP burns from Step-2 Ethereum execution or `recoverViaCctp`.
 */
export async function POST(request: Request) {
  let config: ReturnType<typeof loadBaseBuyTrackingConfig>;
  try {
    config = loadBaseBuyTrackingConfig();
  } catch {
    return Response.json(
      {ok: false, message: "Base purchase tracking is unavailable."},
      {status: 503, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
  const refused = baseRouteGuard(request);
  if (refused) return refused;
  const limited = checkBridgeRouteRateLimit(request, "base-buy-status", 30);
  if (limited) return limited;

  let body: unknown;
  try {
    body = await readBridgeBody(request);
  } catch {
    return Response.json(
      {ok: false, message: "Invalid Base purchase status request."},
      {status: 400, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
  const payload = body as {baseTxHash?: unknown; refundEthTxHash?: unknown; owner?: unknown};
  if (payload?.baseTxHash !== undefined && payload?.refundEthTxHash !== undefined) {
    return Response.json(
      {ok: false, message: "Provide either baseTxHash or refundEthTxHash, not both."},
      {status: 400, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
  const isRefundLookup = payload?.refundEthTxHash !== undefined && payload?.baseTxHash === undefined;
  const txHash = isRefundLookup ? payload?.refundEthTxHash : payload?.baseTxHash;
  if (typeof txHash !== "string" || !TX_HASH.test(txHash) || ZERO_HASH.test(txHash)) {
    return Response.json(
      {
        ok: false,
        message: isRefundLookup
          ? "refundEthTxHash must be a non-zero 32-byte hex transaction hash."
          : "baseTxHash must be a non-zero 32-byte hex transaction hash.",
      },
      {status: 400, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
  let owner: Address | undefined;
  if (payload?.owner !== undefined) {
    try {
      owner = baseAddress(payload.owner, "owner");
    } catch {
      return Response.json(
        {ok: false, message: "owner must be a checksummed non-zero EVM address."},
        {status: 400, headers: BRIDGE_RESPONSE_HEADERS},
      );
    }
  }

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(25_000)]);
  try {
    if (isRefundLookup) {
      // Ethereum -> Base Standard CCTP V2 refund burn emitted by BaseCctpBuyComposer / BaseCctpDepositComposer.refundToBase.
      const iris = await fetchBaseIrisStatus(config.irisApiUrl, 0, txHash, undefined, {
        allowedComposers: [config.bindings.buyComposer, config.bindings.depositComposer],
        ...(owner ? {owner} : {}),
        signal,
      });
      if (iris.status === "complete") {
        // CRV-FC-11: Read destination block height BEFORE usedNonces whenever Fast Transfer expiry applies,
        // so monotonic false->true delivery between the two RPC calls cannot falsely report "expired".
        const expBlock = BigInt(iris.expirationBlock);
        const needsExpiryCheck =
          iris.finalityThresholdExecuted < BASE_BRIDGE.cctpStandardFinality && expBlock > 0n;
        let currentBaseBlock: bigint | undefined;
        let baseMinted: boolean | undefined;
        if (config.baseRpc) {
          if (needsExpiryCheck) {
            try {
              currentBaseBlock = await readBaseBlockNumber(config.baseRpc, signal);
            } catch {
              currentBaseBlock = undefined;
            }
          }
          try {
            baseMinted = await readBaseCctpNonceUsed(config.baseRpc, iris.nonce, signal, currentBaseBlock);
          } catch {
            baseMinted = undefined;
          }
        }
        if (baseMinted === true) {
          return new Response(
            bridgeJson({ok: true, iris: {...iris, baseMinted: true}}),
            {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
          );
        }
        if (needsExpiryCheck) {
          // CRV-WEB-17 / CRV-FC-11: Require explicit baseMinted === false AND a pre-read block height
          // before returning "expired"; otherwise fail CLOSED to "pending".
          if (!config.baseRpc || baseMinted !== false || currentBaseBlock === undefined) {
            return new Response(
              bridgeJson({ok: true, iris: {status: "pending"}}),
              {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
            );
          }
          if (currentBaseBlock >= expBlock) {
            return new Response(
              bridgeJson({ok: true, iris: {status: "expired", expirationBlock: iris.expirationBlock}}),
              {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
            );
          }
        }
        return new Response(
          bridgeJson({ok: true, iris: {...iris, ...(baseMinted !== undefined ? {baseMinted} : {})}}),
          {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
        );
      }
      return new Response(
        bridgeJson({ok: true, iris}),
        {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
      );
    }

    const iris = await fetchBaseIrisStatus(config.irisApiUrl, 6, txHash, undefined, {
      allowedComposers: [config.bindings.buyComposer, config.bindings.depositComposer],
      ...(owner ? {owner} : {}),
      signal,
    });
    if (iris.status === "complete") {
      // CRV-FC-11: Read destination Ethereum block height BEFORE usedNonces whenever Fast Transfer expiry
      // applies so delivery landing between the two reads can never falsely report "expired".
      const expBlock = BigInt(iris.expirationBlock);
      const needsExpiryCheck =
        iris.finalityThresholdExecuted < BASE_BRIDGE.cctpStandardFinality && expBlock > 0n;
      let currentEthBlock: bigint | undefined;
      let ethereumExecuted: boolean | undefined;
      if (config.ethereumRpc) {
        if (needsExpiryCheck) {
          try {
            currentEthBlock = await readBaseEthBlockNumber(config.ethereumRpc, signal);
          } catch {
            currentEthBlock = undefined;
          }
        }
        try {
          ethereumExecuted = await readEthCctpNonceUsed(config.ethereumRpc, iris.nonce, signal, currentEthBlock);
        } catch {
          ethereumExecuted = undefined;
        }
      }
      if (ethereumExecuted === true) {
        return new Response(
          bridgeJson({ok: true, iris: {...iris, ethereumExecuted: true}}),
          {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
        );
      }

      if (needsExpiryCheck) {
        // Circle CCTP V2 Fast Transfer `expirationBlock` is a DESTINATION-chain block number (Ethereum for Base -> ETH).
        // CRV-WEB-17 / CRV-FC-11: Require explicit ethereumExecuted === false AND pre-read currentEthBlock; fail CLOSED to "pending".
        if (!config.ethereumRpc || ethereumExecuted !== false || currentEthBlock === undefined) {
          return new Response(
            bridgeJson({ok: true, iris: {status: "pending"}}),
            {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
          );
        }
        if (currentEthBlock >= expBlock) {
          return new Response(
            bridgeJson({ok: true, iris: {status: "expired", expirationBlock: iris.expirationBlock}}),
            {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
          );
        }
      }

      // Quote fresh LayerZero return native fee on Ethereum with +20% refundable headroom
      // (`BaseCctpComposerBase.execute` atomically refunds 100% of unused msg.value to msg.sender).
      let returnNativeFeeWei: string | undefined;
      const decodedHook = iris.hookData ? decodeBaseCctpHookData(iris.hookData) : null;
      const quoteRecipient = owner ?? decodedHook?.recipient;
      if (config.ethereumRpc && quoteRecipient) {
        try {
          await ensureBaseRpcChainId(config.ethereumRpc, BASE_BRIDGE.ethereumChain, signal);
          const ethClient = createBaseEthRpcClient(config.ethereumRpc, signal);
          const fee = await ethClient.readContract({
            address: config.bindings.adapter,
            abi: STARGATE_ABI,
            functionName: "quoteSend",
            args: [
              {
                dstEid: BASE_BRIDGE.baseEid,
                to: baseRecipientWord(quoteRecipient),
                amountLD: BASE_BRIDGE.ethereumShareDust,
                minAmountLD: BASE_BRIDGE.ethereumShareDust,
                extraOptions: "0x" as Hex,
                composeMsg: "0x" as Hex,
                oftCmd: "0x" as Hex,
              },
              false,
            ],
          }) as {nativeFee: bigint; lzTokenFee: bigint};
          if (fee.nativeFee > 0n && fee.lzTokenFee === 0n) {
            const buffered = (fee.nativeFee * 120n + 99n) / 100n;
            if (buffered <= BASE_BRIDGE.maxNativeFeeWei) {
              returnNativeFeeWei = buffered.toString();
            }
          }
        } catch {
          // Caller can fall back to the saved quote's returnNativeFeeWei if quoteSend transiently fails.
        }
      }

      return new Response(
        bridgeJson({
          ok: true,
          iris: {
            ...iris,
            ...(ethereumExecuted !== undefined ? {ethereumExecuted} : {}),
            ...(returnNativeFeeWei ? {returnNativeFeeWei} : {}),
          },
        }),
        {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
      );
    }

    return new Response(
      bridgeJson({ok: true, iris}),
      {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
    );
  } catch (err) {
    if (err instanceof BaseIrisAmbiguousError) {
      return Response.json(
        {ok: false, message: "Multiple Base purchase burns were found in this transaction; specify owner to disambiguate."},
        {status: 409, headers: BRIDGE_RESPONSE_HEADERS},
      );
    }
    return Response.json(
      {ok: false, message: "A fresh Base purchase status could not be read."},
      {status: 503, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
}

export function GET(): Response { return basePostMethodNotAllowed(); }
export function HEAD(): Response { return basePostMethodNotAllowed(); }
export function OPTIONS(): Response { return basePostMethodNotAllowed(); }
export function PUT(): Response { return basePostMethodNotAllowed(); }
export function PATCH(): Response { return basePostMethodNotAllowed(); }
export function DELETE(): Response { return basePostMethodNotAllowed(); }
