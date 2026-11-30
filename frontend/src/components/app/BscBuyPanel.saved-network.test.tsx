import {cleanup, render, screen} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {BscBuyPanel} from '@/components/app/BscBuyPanel';
import {bindingId} from '@/lib/bscBridge';
import {bridgeJson, prepareBscBuy} from '@/lib/bscBuyQuote';
import {ALICE, NOW, FixtureReader, fixtureBindings} from '@/test/fixtures/bscBridge';
import {testnetReaders} from '@/test/fixtures/bscTestnet';

const h = vi.hoisted(() => ({bindings:undefined as unknown, chainId:97}));
vi.mock('wagmi', () => ({useAccount:() => ({address:'0x9999999999999999999999999999999999999999',chainId:h.chainId})}));
vi.mock('@/lib/bscBuyClient', () => ({bridgeRequest:vi.fn(async () => ({bindings:h.bindings})),
  readBscTokenBalance:vi.fn().mockResolvedValue(100n*10n**18n),bscWalletPort:vi.fn(),bscNonceReader:vi.fn(),switchToBsc:vi.fn(),verifyApprovalHash:vi.fn(),verifySourceHash:vi.fn()}));
const TX = `0x${'a1'.repeat(32)}` as const;
beforeEach(() => {localStorage.clear(); vi.spyOn(Date,'now').mockReturnValue(NOW);});
afterEach(() => {cleanup();vi.restoreAllMocks();vi.unstubAllEnvs();});

describe('outside review: saved processing links preserve their original network name', () => {
  it.each(['ethereum-bsc-mainnet','sepolia-bsc-testnet'] as const)('labels a retained %s receipt with its original chain after changing profile', async original => {
    vi.stubEnv('NEXT_PUBLIC_BSC_BRIDGE_PROFILE',original);
    const testnet = original === 'sepolia-bsc-testnet';
    const x = testnet ? testnetReaders() : (() => {const b=fixtureBindings();return {b,e:new FixtureReader(1,b),s:new FixtureReader(56,b)};})();
    const q = await prepareBscBuy(x.b,{account:ALICE,asset:'USDT',route:'direct',amount:testnet?100_000_001n:100n*10n**18n,slippageBps:50n},x.e,x.s,()=>NOW);
    const saved = bridgeJson({version:1,binding:bindingId(x.b),...(testnet?{profile:'sepolia-bsc-testnet'}:{}),account:ALICE,asset:'USDT',route:'direct',phase:'submitted',quote:q,slippageBps:'50',createdAt:NOW,sourceHash:TX,
      progress:{phase:'refund-pending',ethereumCursor:'500',bscCursor:'700',composeHash:TX,amount:testnet?'99800000':(99_800_000n*10n**12n).toString(),asset:'USDT'}});
    const key=`frv:bsc-buy:v1:${ALICE.toLowerCase()}`; localStorage.setItem(key,saved);
    vi.stubEnv('NEXT_PUBLIC_BSC_BRIDGE_PROFILE',testnet?'ethereum-bsc-mainnet':'sepolia-bsc-testnet');
    h.chainId=testnet?56:97;h.bindings=testnet?fixtureBindings():testnetReaders().b;
    render(<BscBuyPanel active/>);
    const source=await screen.findByRole('link',{name:/Source transaction/});
    expect(source).toHaveAttribute('href',`https://${testnet?'testnet.bscscan.com':'bscscan.com'}/tx/${TX}`);
    expect(screen.getByRole('link',{name:'Track outbound message on LayerZero'})).toHaveAttribute('href',`https://${testnet?'testnet.':''}layerzeroscan.com/tx/${TX}`);
    expect(screen.getByText('99.8 USDT')).toBeInTheDocument();
    const compose=screen.getByRole('link',{name:/processing/});
    expect(compose).toHaveAttribute('href',`https://${testnet?'sepolia.etherscan.io':'etherscan.io'}/tx/${TX}`);
    expect(localStorage.getItem(key)).toBe(saved);
    expect(compose).toHaveTextContent(`${testnet?'Sepolia':'Ethereum'} processing`);
  });
});
