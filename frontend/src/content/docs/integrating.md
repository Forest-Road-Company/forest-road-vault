# Integrating with USDfr and sUSDfr

This page states the ways our tokens depart from what an integrator would assume from their
interfaces. Everything here is a property of shipped source, not a roadmap. If you are wiring a
router, an aggregator, a vault adapter or a yield-tokenisation protocol, read this first. Several
of these are invisible in the ABI and will surface as unexplained reverts.

## sUSDfr is ERC-4626 only partially: redemption is asynchronous

`sUSDfr` implements the full ERC-4626 interface: all sixteen mandated functions with correct
signatures, both `Deposit` and `Withdraw` events, and the complete ERC-20 share surface.

**But `withdraw()` and `redeem()` are not synchronous and are not callable by holders.** Senior exit
runs through the `RedemptionQueue`, where each request waits out a governed admission cooldown
(`RedemptionQueue.redeemCooldown`, configurable 21–180 days, currently 21 days from `requestedAt`,
distinct from `ReserveManager`'s separate 21-day primary USDC deposit seasoning clock) before it can
fill. Both functions are gated so that the only workable
combination is `owner == msg.sender == redemptionQueue`. Concretely:

- An ordinary holder calling `redeem()` reverts. So does a contract holding shares on a user's behalf.
- The ERC-4626 approval flow, a spender redeeming an owner's shares under an allowance, has **no**
  satisfying combination, because the guard tests the caller rather than the owner.
- In healthy operation, `maxWithdraw()` and `maxRedeem()` return `0` for every address except the
  queue (note that both can still revert for any caller — including ordinary holders — if the
  configured impairment source is unreadable, because `unresolvedPastDueExposure()` runs before the
  `owner == redemptionQueue()` check; see **Conversion views can revert** below).

To exit, a holder requests through the queue and claims after settlement. If you are building on
top of `sUSDfr`, treat it as an asynchronous-redemption vault (the shape ERC-7540 describes) rather
than a standard 4626 vault, even though it does not implement ERC-7540 and does not signal async
semantics on-chain. `supportsInterface` does not return true for `IERC4626`.

Entry is synchronous: `deposit()` and `mint()` behave like ordinary ERC-4626 entry points, while
the token's compliance checks still apply to the receiver.

## NAV includes earned but unreceived interest

Ethereum V2 recognizes earned cash and PIK interest continuously from each facility's frozen
basis. `totalAssets()` therefore changes with time even when no repayment transaction has occurred.
The protocol interest split and sUSDfr performance fee are applied to that earned income as it
streams; receipt or PIK capitalization must not be treated by an integrator as new income a second
time.

PIK capitalization remains a contractual schedule event. A facility may have continuously earned
PIK in NAV while its on-chain principal does not change until the scheduled boundary is serviced.
Quotes should be read at one block and should not be cached across a lifecycle transaction,
default declaration or keeper checkpoint.

## Every balance change carries a fail-closed points hook (`PointsHookGas`)

`USDfr` and `sUSDfr` both run a participation-points hook inside `_update`. Governance proposal
FRV-007 (executed 30 September 2026) replaced the earlier fixed 500,000-gas floor with
`PointsHookGas`:

- **Retained budget & forwarding cap (`PointsHookGas.sol:20-66`):** on entering the hook, the token
  retains `retained = POST_HOOK_RESERVE (30,000) + followingReserve + CALL_PREPARATION_GAS (5,000)`
  gas and reverts with `PointsHook_InsufficientGas(available, retained + 1)` if `gasleft() <= retained`.
  Otherwise it computes `afterCallCost = available - 5,000`, `eip150 = afterCallCost - afterCallCost / 64`,
  and forwards `hookGas = min(available - retained, eip150, MAX_HOOK_GAS (2,500,000))` to `PointsModule`.
- **Empty-failure classifier (`FAILURE_CLASSIFICATION_GAS = 2,000,000`):** if the points hook fails
  with empty return data (`returnSize == 0`), `requireSafeFailure(hookGas, returnSize)` tests the
  forwarded `hookGas` alone (excluding retained epilogue/preparation reserves) and reverts with
  `PointsHook_InsufficientGas` whenever `hookGas < 2,000,000`. Genuine typed reverts from
  `PointsModule` (`returnSize > 0`) — or empty failures where `hookGas >= 2,000,000` was actually
  offered — emit `PointsHookFailed` and allow the transfer to complete so a degraded points module
  cannot freeze ERC-20 transfers.

The practical consequence for integrators:

- **Ordinary wallets and standard routers are fine.** `eth_estimateGas` sizes gas to clear the
  points hook normally (no fixed 500,000-gas overhead on simple transfers).
- **Tight fixed stipends can still revert.** Any wrapper that caps subcall gas tightly enough to
  starve `PointsModule` will revert with `PointsHook_InsufficientGas` instead of silently dropping
  points accounting.
- **Multi-hop routes should pass full available gas** rather than hardcoded small stipends on
  `USDfr` or `sUSDfr` hops.

## Transfers are permissionless but jurisdiction-screened

Share and token transfers are **not** gated by ordinary allowlist membership. A wallet-specific
jurisdiction block denies a transfer if either party is blocked and not a protocol module. Burns
remain available so the protocol can reduce supply safely.

For integrators this means a DEX pool or router does not need allowlisting, but a token that can
refuse a specific recipient is unusual, and aggregators generally do not model it. Expect occasional
route failures that look opaque unless you decode `SUSDfr_TransferBlocked` or `USDfr_TransferNotAllowed`.

Note the asymmetry: **minting and redeeming USDfr against USDC is KYC-gated**, while transferring
either token is not.

## `sUSDfr.decimals()` is 24

The vault uses a six-decimal virtual-share offset over an 18-decimal asset, so `decimals()` returns
`24` and par for one whole share (`convertToAssets(1e24)` and `currentExchangeRate()`) is `1e18`
USDfr base units (whereas `convertToAssets(1e18)` returns `1e12`). This is OpenZeppelin's standard inflation-attack defence and is
spec-legal, but it has repeatedly caught reviewers who assumed 18. Any hardcoded scaling constant
against `sUSDfr` share amounts should be derived from `decimals()`.

## Conversion views can revert

`convertToShares()`, `convertToAssets()`, `maxWithdraw()`, and `maxRedeem()` can revert when the
impairment source is unreadable or returns a semantically invalid ordering (for `maxWithdraw()` and
`maxRedeem()`, `unresolvedPastDueExposure()` executes before the `owner == redemptionQueue()` check,
so ordinary holders also revert if the source is unreadable). ERC-4626 requires the conversions not
to revert except on overflow, and requires `maxWithdraw` and `maxRedeem` not to revert at all, so
this is a genuine deviation rather than a documented design choice.

It is reachable only in a degraded state: the protocol provides
`clearUnreadableImpairmentSource()` to recover, but if you price off `convertToAssets()`, handle
the revert rather than assuming a number. In particular, an adapter that derives an exchange rate
from `convertToAssets(1e24)` (one full 24-decimal share) will propagate the failure to everything downstream of it.

`totalAssets()` and `totalSupply()` do **not** touch that path and cannot revert for this reason.

## Three asset bases coexist

Do not assume one "assets" number. Entry prices off realised `totalAssets()`; exit prices off a
conservative `redemptionTotalAssets()`; performance measurement uses a third base that excludes
temporary curator and sGROVE capital. Mixing them has produced High-severity findings in our own review history. If you are
comparing an amount against a total, check which base you are holding.

## Where to look next

The [audit register](/docs/audit) records each review's scope, material findings and
disposition, including accepted findings. The [security](/docs/security) and
[live-status](/docs/status) pages state what was reviewed, what ran on mainnet, and which
observations or operating dependencies remain.
