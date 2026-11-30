import {afterEach, describe, expect, it, vi} from 'vitest';
import {bscTestnet, sepolia} from 'viem/chains';
import type {CreateConnectorFn} from 'wagmi';
import {bscBuyBuildEnabled} from './bscBridge';
import {parseBuyInput} from './bscBuyQuote';
import {loadBscBuyConfig} from './bscBuy.server';
import {withBscWalletSession} from './bscWalletConnector';
import {ALICE, fixtureBindings} from '@/test/fixtures/bscBridge';

afterEach(() => vi.unstubAllEnvs());
function selectTestnet() {
  vi.stubEnv('NEXT_PUBLIC_BSC_BRIDGE_PROFILE', 'sepolia-bsc-testnet');
  vi.stubEnv('NEXT_PUBLIC_CHAIN_ID', '11155111');
  vi.stubEnv('NEXT_PUBLIC_CROSS_CHAIN_BUY', 'true');
}
describe('explicit testnet profile boundaries', () => {
  it('admits the separately selected Sepolia profile while remaining flag-gated', () => {
    selectTestnet();
    expect(bscBuyBuildEnabled()).toBe(true);
    vi.stubEnv('NEXT_PUBLIC_CROSS_CHAIN_BUY', 'false');
    expect(bscBuyBuildEnabled()).toBe(false);
  });
  it('interprets one source USDT as one million base units on the selected testnet', () => {
    selectTestnet();
    expect(parseBuyInput({account: ALICE, asset: 'USDT', route: 'direct', amount: '1000000', slippageBps: '5'}).amount).toBe(1_000_000n);
  });
  it('loads explicit testnet deployment metadata without using mainnet protocol fallbacks', () => {
    selectTestnet();
    const b = fixtureBindings();
    const protocol = {vault: '0x9191919191919191919191919191919191919191', usdfr: '0x9090909090909090909090909090909090909090', compliance: '0x9292929292929292929292929292929292929292', poolManager: '0x9393939393939393939393939393939393939393', v4Quoter: '0x9494949494949494949494949494949494949494'};
    const protocolCodeHashes = Object.fromEntries(Object.keys(protocol).map(k => [k, b.codeHashes.adapter]));
    const result = loadBscBuyConfig({NEXT_PUBLIC_BSC_BRIDGE_PROFILE: 'sepolia-bsc-testnet', NEXT_PUBLIC_CHAIN_ID: '11155111', NEXT_PUBLIC_CROSS_CHAIN_BUY: 'true', BSC_BUY_ENABLED: 'true', BSC_BUY_DEPLOYMENT_JSON: JSON.stringify({...b, profile: 'sepolia-bsc-testnet', protocol, protocolCodeHashes}), BSC_BUY_ETHEREUM_RPC_URL: 'https://sepolia.invalid', BSC_BUY_BSC_RPC_URL: 'https://bsc-testnet.invalid'});
    expect(result.bindings).toMatchObject({profile: 'sepolia-bsc-testnet', protocol});
  });
  it('adds chain97 only to the explicitly selected wallet session', () => {
    const create = vi.fn(config => config);
    const connector = withBscWalletSession(create as unknown as CreateConnectorFn, true, bscTestnet);
    connector({chains: [sepolia]} as never);
    expect(create.mock.calls[0][0].chains.map((chain: {id: number}) => chain.id)).toEqual([11155111, 97]);
  });
});
