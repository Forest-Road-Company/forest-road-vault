import {describe, expect, it} from "vitest";
import {
  applyShareBasisEvents,
  INITIAL_SHARE_BASIS_STATE,
  walletDirectDepositBasis,
} from "@/lib/yield";

const E18 = 10n ** 18n;
const E24 = 10n ** 24n;

describe("lot-based share basis tracking (H10)", () => {
  it("tracks deposit -> full exit -> fresh deposit at higher NAV without phantom P&L", () => {
    const state = applyShareBasisEvents(INITIAL_SHARE_BASIS_STATE, [
      {kind: "deposit", blockNumber: 10n, logIndex: 0, assets: 100n * E18, shares: 100n * E24},
      {kind: "transfer_out", blockNumber: 20n, logIndex: 0, shares: 100n * E24},
      {kind: "deposit", blockNumber: 30n, logIndex: 0, assets: 105n * E18, shares: 100n * E24},
    ]);
    expect(state.hasExternalShareTransfer).toBe(false);
    expect(walletDirectDepositBasis(state, 100n * E24)).toBe(105n * E18);
  });

  it("reduces basis proportionally on partial exit before a second deposit", () => {
    const state = applyShareBasisEvents(INITIAL_SHARE_BASIS_STATE, [
      {kind: "deposit", blockNumber: 10n, logIndex: 0, assets: 100n * E18, shares: 100n * E24},
      {kind: "transfer_out", blockNumber: 20n, logIndex: 0, shares: 50n * E24},
      {kind: "deposit", blockNumber: 30n, logIndex: 0, assets: 60n * E18, shares: 50n * E24},
    ]);
    expect(walletDirectDepositBasis(state, 100n * E24)).toBe(110n * E18);
  });

  it("withholds basis while externally transferred shares are held and recovers cleanly after full exit", () => {
    const holdingExternal = applyShareBasisEvents(INITIAL_SHARE_BASIS_STATE, [
      {kind: "transfer_in", blockNumber: 10n, logIndex: 0, shares: 10n * E24},
      {kind: "deposit", blockNumber: 20n, logIndex: 0, assets: 50n * E18, shares: 50n * E24},
    ]);
    expect(holdingExternal.hasExternalShareTransfer).toBe(true);
    expect(walletDirectDepositBasis(holdingExternal, 60n * E24)).toBeNull();

    const afterReset = applyShareBasisEvents(holdingExternal, [
      {kind: "transfer_out", blockNumber: 30n, logIndex: 0, shares: 60n * E24},
      {kind: "deposit", blockNumber: 40n, logIndex: 0, assets: 25n * E18, shares: 24n * E24},
    ]);
    expect(afterReset.hasExternalShareTransfer).toBe(false);
    expect(walletDirectDepositBasis(afterReset, 24n * E24)).toBe(25n * E18);
  });

  it("fails closed when tracked shares disagree with live wallet balance", () => {
    const state = applyShareBasisEvents(INITIAL_SHARE_BASIS_STATE, [
      {kind: "deposit", blockNumber: 10n, logIndex: 0, assets: 100n * E18, shares: 100n * E24},
    ]);
    expect(walletDirectDepositBasis(state, 99n * E24)).toBeNull();
  });

  it("WEB-09 (D053): covers all 4 wallet cost-basis cases (self-funded, third-party-funded, external transfer, full-exit reset)", () => {
    // Case 1: Pure self-funded direct deposit (sender === owner -> thirdPartyFunded: false)
    const selfFunded = applyShareBasisEvents(INITIAL_SHARE_BASIS_STATE, [
      {kind: "deposit", blockNumber: 10n, logIndex: 0, assets: 500n * E18, shares: 500n * E24, thirdPartyFunded: false},
    ]);
    expect(selfFunded.hasThirdPartyDeposit).toBe(false);
    expect(selfFunded.hasExternalShareTransfer).toBe(false);
    expect(walletDirectDepositBasis(selfFunded, 500n * E24)).toBe(500n * E18);

    // Case 2: Third-party-funded deposit (sender !== owner -> thirdPartyFunded: true) MUST withhold personal basis
    const thirdParty = applyShareBasisEvents(INITIAL_SHARE_BASIS_STATE, [
      {kind: "deposit", blockNumber: 10n, logIndex: 0, assets: 500n * E18, shares: 500n * E24, thirdPartyFunded: false},
      {kind: "deposit", blockNumber: 15n, logIndex: 0, assets: 250n * E18, shares: 250n * E24, thirdPartyFunded: true},
    ]);
    expect(thirdParty.hasThirdPartyDeposit).toBe(true);
    expect(thirdParty.trackedShares).toBe(750n * E24);
    expect(walletDirectDepositBasis(thirdParty, 750n * E24)).toBeNull();

    // Case 3: External ERC-20 share transfer in MUST withhold personal basis
    const externalIn = applyShareBasisEvents(selfFunded, [
      {kind: "transfer_in", blockNumber: 20n, logIndex: 0, shares: 100n * E24},
    ]);
    expect(externalIn.hasExternalShareTransfer).toBe(true);
    expect(walletDirectDepositBasis(externalIn, 600n * E24)).toBeNull();

    // Case 4: Full exit to 0 followed by fresh self-funded deposit resets both flags cleanly
    const resetAfterThirdParty = applyShareBasisEvents(thirdParty, [
      {kind: "transfer_out", blockNumber: 30n, logIndex: 0, shares: 750n * E24},
      {kind: "deposit", blockNumber: 40n, logIndex: 0, assets: 120n * E18, shares: 100n * E24, thirdPartyFunded: false},
    ]);
    expect(resetAfterThirdParty.hasThirdPartyDeposit).toBe(false);
    expect(resetAfterThirdParty.hasExternalShareTransfer).toBe(false);
    expect(walletDirectDepositBasis(resetAfterThirdParty, 100n * E24)).toBe(120n * E18);
  });
});
