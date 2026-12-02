import {EthereumProvider} from "@walletconnect/ethereum-provider";
import {afterEach, beforeEach, describe, expect, it, type MockInstance, vi} from "vitest";
import {http} from "viem";
import {base, bsc, mainnet} from "wagmi/chains";

let providerInit: MockInstance<typeof EthereumProvider.init>;

beforeEach(() => {
  providerInit = vi.spyOn(EthereumProvider, "init").mockImplementation(async () => ({
    on: vi.fn(),
    once: vi.fn(),
    off: vi.fn(),
    removeListener: vi.fn(),
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    request: vi.fn(async () => "0x1"),
    enable: vi.fn(async () => []),
    accounts: [],
    chainId: 1,
    events: {setMaxListeners: vi.fn()},
  }) as unknown as Awaited<ReturnType<typeof EthereumProvider.init>>);
});

const MAINNET_ADDRESS_ENV = [
  "NEXT_PUBLIC_USDFR_ADDRESS",
  "NEXT_PUBLIC_SUSDFR_ADDRESS",
  "NEXT_PUBLIC_COMPLIANCE_REGISTRY_ADDRESS",
  "NEXT_PUBLIC_MINT_REDEEM_CONTROLLER_ADDRESS",
  "NEXT_PUBLIC_RESERVE_MANAGER_ADDRESS",
  "NEXT_PUBLIC_REDEMPTION_QUEUE_ADDRESS",
  "NEXT_PUBLIC_CLAIM_BRIDGE_ADDRESS",
  "NEXT_PUBLIC_COLLATERAL_REGISTRY_ADDRESS",
  "NEXT_PUBLIC_CURATOR_MODULE_ADDRESS",
  "NEXT_PUBLIC_WATERFALL_ENGINE_ADDRESS",
  "NEXT_PUBLIC_DEFAULT_MANAGER_ADDRESS",
  "NEXT_PUBLIC_ASSESSED_IMPAIRMENT_SOURCE_ADDRESS",
  "NEXT_PUBLIC_ATTESTATION_ORACLE_ADDRESS",
  "NEXT_PUBLIC_POINTS_MODULE_ADDRESS",
  "NEXT_PUBLIC_GROVE_ADDRESS",
  "NEXT_PUBLIC_SGROVE_ADDRESS",
  "NEXT_PUBLIC_GROVE_VOTES_AGGREGATOR_ADDRESS",
  "NEXT_PUBLIC_GOVERNOR_ADDRESS",
  "NEXT_PUBLIC_TIMELOCK_ADDRESS",
  "NEXT_PUBLIC_MTM_EXECUTOR_ADDRESS",
] as const;

const ENV_KEYS = [
  "NEXT_PUBLIC_CHAIN_ID",
  "NEXT_PUBLIC_PROTOCOL_DEPLOYMENT_BLOCK",
  "NEXT_PUBLIC_MAINNET_DEPLOYMENT_HASH",
  "NEXT_PUBLIC_MAINNET_MANIFEST_SHA256",
  "NEXT_PUBLIC_SUSDFR_FEE_ABI_VERSION",
  "NEXT_PUBLIC_RPC_URL",
  "NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID",
  "NEXT_PUBLIC_BASE_BUY",
  "NEXT_PUBLIC_BASE_PRIMARY_MINT",
  "NEXT_PUBLIC_BASE_REDEEM",
  "NEXT_PUBLIC_BASE_MORPHO",
  "NEXT_PUBLIC_CROSS_CHAIN_BUY",
  "NEXT_PUBLIC_BSC_REDEEM",
  "NEXT_PUBLIC_BSC_MORPHO",
  ...MAINNET_ADDRESS_ENV,
] as const;

const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

function seedMainnetEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.NEXT_PUBLIC_CHAIN_ID = "1";
  process.env.NEXT_PUBLIC_PROTOCOL_DEPLOYMENT_BLOCK = "23000000";
  process.env.NEXT_PUBLIC_MAINNET_DEPLOYMENT_HASH = `0x${"ab".repeat(32)}`;
  process.env.NEXT_PUBLIC_MAINNET_MANIFEST_SHA256 = "cd".repeat(32);
  process.env.NEXT_PUBLIC_SUSDFR_FEE_ABI_VERSION = "1";
  process.env.NEXT_PUBLIC_RPC_URL = "/api/rpc";
  process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID = "a".repeat(32);
  MAINNET_ADDRESS_ENV.forEach((name, idx) => {
    process.env[name] = `0x${(idx + 0x100).toString(16).padStart(40, "0")}`;
  });
}

afterEach(() => {
  providerInit?.mockRestore();
  vi.resetModules();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe("BS-FE-01: real WalletConnect connector stays healthy under Base and BSC switches", () => {
  it("never locks out WalletConnect users when Base switches are ON (keeps Ethereum only) and supplies transport when BSC is ON", async () => {
    seedMainnetEnv();

    // 1. Control: all Base and BSC switches OFF.
    {
      const {wagmiConfig} = await import("./wagmi");
      const wc = wagmiConfig.connectors.find((c) => c.id === "walletConnect");
      expect(wc).toBeDefined();
      await expect(wc!.getProvider()).resolves.toBeDefined();
      expect(wagmiConfig.chains.map((c) => c.id)).toEqual([mainnet.id]);
    }

    vi.resetModules();
    providerInit.mockClear();

    // 2. Base switches ON (mainnet): Base namespace attaches same-origin /api/base/rpc (never public mainnet.base.org).
    process.env.NEXT_PUBLIC_BASE_BUY = "true";
    process.env.NEXT_PUBLIC_BASE_REDEEM = "true";
    process.env.NEXT_PUBLIC_BASE_MORPHO = "true";
    {
      const {wagmiConfig} = await import("./wagmi");
      const wc = wagmiConfig.connectors.find((c) => c.id === "walletConnect");
      expect(wc).toBeDefined();
      await expect(wc!.getProvider()).resolves.toBeDefined();
      expect(providerInit).toHaveBeenCalledTimes(1);
      const initArgs = (providerInit.mock.calls[0] as unknown[] | undefined)?.[0] as {rpcMap?: Record<string, string>} | undefined;
      expect(initArgs?.rpcMap?.[String(mainnet.id)]).toBeDefined();
      expect(initArgs?.rpcMap?.[String(base.id)]).toBe(`${window.location.origin}/api/base/rpc`);
    }

    vi.resetModules();
    providerInit.mockClear();

    // 3. BSC switch ON alongside Base switches ON: real connector initializes with same-origin transports for both chains.
    process.env.NEXT_PUBLIC_CROSS_CHAIN_BUY = "true";
    {
      const {wagmiConfig} = await import("./wagmi");
      const wc = wagmiConfig.connectors.find((c) => c.id === "walletConnect");
      expect(wc).toBeDefined();
      await expect(wc!.getProvider()).resolves.toBeDefined();
      const initArgs = (providerInit.mock.calls[0] as unknown[] | undefined)?.[0] as {rpcMap?: Record<string, string>} | undefined;
      expect(initArgs?.rpcMap?.[String(mainnet.id)]).toBeDefined();
      expect(initArgs?.rpcMap?.[String(bsc.id)]).toBe(`${window.location.origin}/api/bsc/rpc`);
      expect(initArgs?.rpcMap?.[String(base.id)]).toBe(`${window.location.origin}/api/base/rpc`);
    }

    // 4. Direct check of withBaseWalletSession attaching custom read transport factory for Base.
    const {walletConnect} = await import("wagmi/connectors/walletConnect");
    const {createConfig} = await import("wagmi");
    const {withBaseWalletSession} = await import("./bscWalletConnector");
    const cfg = createConfig({
      chains: [mainnet],
      connectors: [
        withBaseWalletSession(
          walletConnect({projectId: "a".repeat(32), showQrModal: false}),
          true,
          base,
          () => http("https://base-read.example.invalid"),
        ),
      ],
      transports: {[mainnet.id]: http("https://eth-read.example.invalid")},
      ssr: true,
    });
    const wc = cfg.connectors.find((c) => c.id === "walletConnect");
    await expect(wc!.getProvider()).resolves.toBeDefined();
  });
});
