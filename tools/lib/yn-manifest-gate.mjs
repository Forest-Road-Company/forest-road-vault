/**
 * Shared YieldNetworkVault mainnet manifest & RPC build-gate helpers (`CRV-YN5-01`, `CRV-YN5-04`, `L-4`).
 * Imported by `tools/frontend-env-from-manifest.mjs` and exercised directly in behavioral unit tests
 * against local mock JSON-RPC servers across both Phase-1 (`preExemptionLaunch: true`) and Phase-2
 * (`preExemptionLaunch: false`) cutover branches.
 */

const ZERO_ADDR = "0x0000000000000000000000000000000000000000";

function isNonZeroAddress(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value) && value.toLowerCase() !== ZERO_ADDR;
}

function decodeWordAddr(raw) {
  return typeof raw === "string" && /^0x0{24}[0-9a-fA-F]{40}$/.test(raw) ? `0x${raw.slice(26).toLowerCase()}` : null;
}

function decodeBoolTrue(raw) {
  return typeof raw === "string" && /^0x0{63}1$/.test(raw);
}

/**
 * Enforces strict bidirectional coupling between `1-yield-network-vault-mainnet.json`'s
 * `preExemptionLaunch` flag and `YN_POINTS_ENABLED` (`CRV-YN5-01`).
 */
export function validateYnPointsEnvPolicy({enabled, preExemptionLaunch, rawYnPointsEnabled}) {
  if (
    rawYnPointsEnabled !== undefined &&
    rawYnPointsEnabled !== "" &&
    rawYnPointsEnabled !== "true" &&
    rawYnPointsEnabled !== "false"
  ) {
    throw new Error('YN_POINTS_ENABLED must be "true" or "false" with no whitespace when set');
  }
  if (preExemptionLaunch && rawYnPointsEnabled !== "false") {
    throw new Error(
      "1-yield-network-vault-mainnet.json sets preExemptionLaunch=true; set YN_POINTS_ENABLED=false until ComplianceRegistry.setProtocolExempt and PointsModule.retireProtocolCustodyPoints execute",
    );
  }
  if (enabled && !preExemptionLaunch && rawYnPointsEnabled !== "true") {
    throw new Error(
      "1-yield-network-vault-mainnet.json is in Phase-2 (preExemptionLaunch is not true); set YN_POINTS_ENABLED=true so Yield Network points are not silently left OFF after protocol-exemption cutover",
    );
  }
}

/**
 * Live Ethereum mainnet RPC verification for YieldNetworkVault (`CRV-YN4-08`, `CRV-YN41-07`, `CRV-YN5-04`).
 */
export async function verifyYnVaultMainnetRpc({
  ethRpcUrl,
  archiveRpcUrl,
  ynCheck,
  deployment,
  rpcCall,
  keccak256,
  toFunctionSelector,
}) {
  if (!ynCheck) return;
  const effectiveArchiveUrl = archiveRpcUrl || ethRpcUrl;
  const code = await rpcCall(ethRpcUrl, "eth_getCode", [ynCheck.vault, "latest"]);
  if (typeof code !== "string" || !/^0x[0-9a-fA-F]*$/.test(code) || /^0x0*$/i.test(code)) {
    throw new Error(`YieldNetworkVault has no deployed runtime bytecode at ${ynCheck.vault}`);
  }
  if (ynCheck.expectedCodeHash && keccak256(code).toLowerCase() !== ynCheck.expectedCodeHash.toLowerCase()) {
    throw new Error(`YieldNetworkVault runtime bytecode hash at ${ynCheck.vault} does not match pinned manifest`);
  }
  if (ynCheck.fromBlock !== null && ynCheck.fromBlock !== undefined) {
    const beforeHex = `0x${(ynCheck.fromBlock - 1n).toString(16)}`;
    const atHex = `0x${ynCheck.fromBlock.toString(16)}`;
    const [codeBefore, codeAt] = await Promise.all([
      rpcCall(effectiveArchiveUrl, "eth_getCode", [ynCheck.vault, beforeHex]),
      rpcCall(effectiveArchiveUrl, "eth_getCode", [ynCheck.vault, atHex]),
    ]);
    const isHexData = (c) => typeof c === "string" && /^0x[0-9a-fA-F]*$/.test(c);
    const hasCode = (c) => isHexData(c) && !/^0x0*$/i.test(c);
    if (!isHexData(codeBefore) || !isHexData(codeAt)) {
      throw new Error(
        `ETHEREUM_ARCHIVE_RPC_URL returned malformed eth_getCode response while verifying YN_VAULT_FROM_BLOCK (${ynCheck.fromBlock})`,
      );
    }
    if (hasCode(codeBefore) || !hasCode(codeAt)) {
      throw new Error(
        `YN_VAULT_FROM_BLOCK (${ynCheck.fromBlock}) is not the exact creation block of YieldNetworkVault (${ynCheck.vault})`,
      );
    }
  }
  const expectedBindings = [
    ["usdc()", deployment.stable],
    ["usdfr()", deployment.usdfr],
    ["susdfr()", deployment.vault],
    ["controller()", deployment.controller],
    ["queue()", deployment.queue],
    ["compliance()", deployment.compliance],
    ["reserves()", deployment.reserves],
  ];
  await Promise.all(
    expectedBindings.map(async ([sig, expectedAddr]) => {
      const sel = toFunctionSelector(sig);
      const raw = await rpcCall(ethRpcUrl, "eth_call", [{to: ynCheck.vault, data: sel}, "latest"]);
      if (decodeWordAddr(raw) !== String(expectedAddr).toLowerCase()) {
        throw new Error(`Live YieldNetworkVault.${sig} does not match canonical mainnet deployment manifest`);
      }
    }),
  );

  // CRV-YN4-08: Verify YieldNetworkVault is KYC-allowlisted on ComplianceRegistry unconditionally,
  // and (unless explicit preExemptionLaunch=true with YN_POINTS_ENABLED=false) verify protocol-exemption
  // and zero PointsModule custody balances/points at BOTH "latest" and "finalized" so Phase-2 cutover
  // cannot race Ethereum PoS finality (~13m) and 502 /api/points/yn + /api/points/leaderboard.
  const paddedVault = ynCheck.vault.toLowerCase().slice(2).padStart(64, "0");
  const allowedRaw = await rpcCall(ethRpcUrl, "eth_call", [
    {to: deployment.compliance, data: `${toFunctionSelector("isAllowed(address)")}${paddedVault}`},
    "latest",
  ]);
  if (!decodeBoolTrue(allowedRaw)) {
    throw new Error(`Live ComplianceRegistry.isAllowed(${ynCheck.vault}) is not true`);
  }
  if (!ynCheck.preExemptionLaunch) {
    const exemptCall = {to: deployment.compliance, data: `${toFunctionSelector("isProtocolExempt(address)")}${paddedVault}`};
    const [exemptLatest, exemptFinalized] = await Promise.all([
      rpcCall(ethRpcUrl, "eth_call", [exemptCall, "latest"]),
      rpcCall(effectiveArchiveUrl, "eth_call", [exemptCall, "finalized"]),
    ]);
    if (!decodeBoolTrue(exemptLatest)) {
      throw new Error(`Live ComplianceRegistry.isProtocolExempt(${ynCheck.vault}) is not true`);
    }
    if (!decodeBoolTrue(exemptFinalized)) {
      throw new Error(
        `Finalized ComplianceRegistry.isProtocolExempt(${ynCheck.vault}) is not true yet; wait for Ethereum finality (~13 min) before enabling YN points`,
      );
    }
    // CRV-YN41-07 & CRV-YN5-04: Verify PointsModule.trackedBalances(yn) == (0, 0) and pointsOfWallet(yn) == 0
    // against canonical deployment.points AND live sUSDfr.pointsModule() / USDfr.pointsModule() at BOTH
    // "latest" and "finalized" (rejecting 0x0 or mismatched pointsModule wiring).
    const verifyPointsCleanAt = async (rpcUrl, blockTag) => {
      const expectedPoints = String(deployment.points ?? "").toLowerCase();
      if (!isNonZeroAddress(expectedPoints)) {
        throw new Error("Mainnet deployment manifest is missing a canonical non-zero .points address");
      }
      const pointsModules = new Set([expectedPoints]);
      for (const [label, target] of [
        ["sUSDfr", deployment.vault],
        ["USDfr", deployment.usdfr],
      ]) {
        const pointsRaw = await rpcCall(rpcUrl, "eth_call", [
          {to: target, data: toFunctionSelector("pointsModule()")},
          blockTag,
        ]);
        const pm = decodeWordAddr(pointsRaw);
        if (!pm || pm === ZERO_ADDR) {
          throw new Error(`Live ${label}.pointsModule() (${blockTag}) is zero or invalid; expected canonical PointsModule ${expectedPoints}`);
        }
        if (pm !== expectedPoints) {
          throw new Error(`Live ${label}.pointsModule() (${blockTag}) is ${pm}; expected canonical PointsModule ${expectedPoints}`);
        }
        pointsModules.add(pm);
      }
      if (pointsModules.size === 0) {
        throw new Error(`No PointsModule addresses verified at ${blockTag}`);
      }
      for (const pointsModule of pointsModules) {
        const [trackedRaw, pointsRaw] = await Promise.all([
          rpcCall(rpcUrl, "eth_call", [
            {to: pointsModule, data: `${toFunctionSelector("trackedBalances(address)")}${paddedVault}`},
            blockTag,
          ]),
          rpcCall(rpcUrl, "eth_call", [
            {to: pointsModule, data: `${toFunctionSelector("pointsOfWallet(address)")}${paddedVault}`},
            blockTag,
          ]),
        ]);
        if (typeof trackedRaw !== "string" || !/^0x0{128}$/.test(trackedRaw)) {
          throw new Error(
            `PointsModule.trackedBalances(${ynCheck.vault}) at ${blockTag} is non-zero; run PointsModule.reconcile(${ynCheck.vault}) / retireProtocolCustodyPoints and wait for finality before enabling YN points`,
          );
        }
        if (typeof pointsRaw !== "string" || !/^0x0{64}$/.test(pointsRaw)) {
          throw new Error(
            `PointsModule.pointsOfWallet(${ynCheck.vault}) at ${blockTag} is non-zero; run PointsModule.retireProtocolCustodyPoints(${ynCheck.vault}) and wait for finality before enabling YN points`,
          );
        }
      }
    };
    await Promise.all([
      verifyPointsCleanAt(ethRpcUrl, "latest"),
      verifyPointsCleanAt(effectiveArchiveUrl, "finalized"),
    ]);
  }

  // Option 1 prerequisite: Verify live sUSDfr exposes passive accountingIndices() with valid RAY indices.
  let indicesRaw;
  try {
    indicesRaw = await rpcCall(ethRpcUrl, "eth_call", [
      {to: deployment.vault, data: toFunctionSelector("accountingIndices()")},
      "latest",
    ]);
  } catch (err) {
    throw new Error(
      `Live sUSDfr (${deployment.vault}) accountingIndices() call reverted or failed (${err instanceof Error ? err.message : String(err)}); complete the Timelock sUSDfr UUPS upgrade before YieldNetworkVault mainnet activation`,
    );
  }
  if (typeof indicesRaw !== "string" || !/^0x[0-9a-fA-F]{128}$/.test(indicesRaw)) {
    throw new Error(
      `Live sUSDfr (${deployment.vault}) does not expose valid accountingIndices(); complete the Timelock sUSDfr UUPS upgrade before YieldNetworkVault mainnet activation`,
    );
  }
  const feeIdx = BigInt(`0x${indicesRaw.slice(2, 66)}`);
  const exitIdx = BigInt(`0x${indicesRaw.slice(66, 130)}`);
  if (feeIdx === 0n || feeIdx > 10n ** 27n || exitIdx < 10n ** 27n) {
    throw new Error(
      `Live sUSDfr (${deployment.vault}) accountingIndices() returned out-of-range values (${feeIdx}, ${exitIdx})`,
    );
  }
}
