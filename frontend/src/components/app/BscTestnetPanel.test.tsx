// Wallet lifecycle fixtures admit a synthetic transport; the retired real route is tested separately.
vi.mock("@/lib/bscBridgeAvailability",()=>({bridgePurchaseAvailability:vi.fn(()=>({available:true}))}));
import {act,cleanup,render,screen,waitFor} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {BscWalletPort} from '@/lib/bscBuyWallet';
import {bridgeJson,prepareBscBuy} from '@/lib/bscBuyQuote';
import {ALICE,NOW,FixtureReader,fixtureBindings} from '@/test/fixtures/bscBridge';
import {testnetReaders} from '@/test/fixtures/bscTestnet';
import {BscBuyPanel} from './BscBuyPanel';
import {bridgePurchaseAvailability} from "@/lib/bscBridgeAvailability";
import {bindingId} from '@/lib/bscBridge';
const h=vi.hoisted(()=>({chainId:97,port:undefined as unknown}));
vi.mock('wagmi',()=>({useAccount:()=>({address:'0x9999999999999999999999999999999999999999',chainId:h.chainId,connector:{getProvider:async()=>({request:vi.fn()})}})}));
vi.mock('@/lib/bscBuyClient',()=>({bridgeRequest:vi.fn(),bscWalletPort:()=>h.port,bscNonceReader:()=>h.port,switchToBsc:vi.fn(),verifyApprovalHash:vi.fn(),verifySourceHash:vi.fn()}));
import {bridgeRequest} from '@/lib/bscBuyClient';
const TX=`0x${'ab'.repeat(32)}` as const;
beforeEach(()=>{
  vi.mocked(bridgePurchaseAvailability).mockReturnValue({available:true});
  vi.mocked(bridgeRequest).mockReset();
  vi.stubEnv('NEXT_PUBLIC_BSC_BRIDGE_PROFILE','sepolia-bsc-testnet');vi.stubEnv('NEXT_PUBLIC_CHAIN_ID','11155111');vi.stubEnv('NEXT_PUBLIC_CROSS_CHAIN_BUY','true');vi.spyOn(Date,'now').mockReturnValue(NOW);h.chainId=97;localStorage.clear();
  h.port={nonce:vi.fn().mockResolvedValue(7n),assertAccountAndChain:vi.fn(async()=>{}),assertAligned:vi.fn(async()=>{}),tokenBalance:vi.fn(async()=>10n**20n),nativeBalance:vi.fn(async()=>10n**18n),allowance:vi.fn(async()=>10n**20n),simulate:vi.fn(async()=>{}),send:vi.fn(async(_to,_data,_value,before)=>{before();return TX;}),waitApproval:vi.fn(async()=>true)} satisfies BscWalletPort;
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_name:unknown,_options:unknown,fn:(lock:unknown)=>unknown)=>fn({name:'test-lock'})}});
  vi.mocked(bridgeRequest).mockImplementation(async(path,body)=>{
    const x=testnetReaders();if(path==='/api/bsc/buy'&&!body)return {bindings:x.b};
    if(path==='/api/bsc/buy'){const input=body as {account:typeof ALICE;asset:'USDT';route:'direct';amount:string;slippageBps:string};return JSON.parse(bridgeJson({quote:await prepareBscBuy(x.b,{...input,amount:BigInt(input.amount),slippageBps:BigInt(input.slippageBps)},x.e,x.s,()=>NOW)}));}
    if(path==='/api/bsc/buy/status')return {progress:{phase:'return-pending',ethereumCursor:'500',bscCursor:'700',sourceGuid:TX,returnGuid:TX,composeHash:TX}};
    throw new Error('Unconfigured test route');
  });
});
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.unstubAllEnvs();});
async function review(){const u=userEvent.setup();await u.type(screen.getByLabelText('Amount on BNB Chain Testnet'),'100.000001');await u.click(screen.getByRole('button',{name:'Get quote'}));await screen.findByText('Minimum on BNB Chain Testnet');return u;}
describe('explicit testnet UI and lifecycle',()=>{
  it('keeps a saved mainnet source link on its original network after selecting testnet',async()=>{
    vi.stubEnv('NEXT_PUBLIC_BSC_BRIDGE_PROFILE','');const b=fixtureBindings(),quote=await prepareBscBuy(b,{account:ALICE,asset:'USDC',route:'direct',amount:10n**18n,slippageBps:5n},new FixtureReader(1,b),new FixtureReader(56,b),()=>NOW);vi.stubEnv('NEXT_PUBLIC_BSC_BRIDGE_PROFILE','sepolia-bsc-testnet');
    const key=`frv:bsc-buy:v1:${ALICE.toLowerCase()}`,saved=bridgeJson({version:1,binding:bindingId(b),account:ALICE,asset:'USDC',route:'direct',phase:'submitted',quote,slippageBps:'5',createdAt:NOW,sourceHash:TX});localStorage.setItem(key,saved);render(<BscBuyPanel active/>);
    expect(await screen.findByRole('link',{name:/Source transaction/})).toHaveAttribute('href',`https://bscscan.com/tx/${TX}`);expect(localStorage.getItem(key)).toBe(saved);expect(screen.getByText(/saved transfer belongs to Ethereum \/ BNB Chain/)).toBeInTheDocument();expect(vi.mocked(bridgeRequest).mock.calls.some(([path])=>path==='/api/bsc/buy/status')).toBe(false);expect((h.port as BscWalletPort).send).not.toHaveBeenCalled();
  });
  it('labels both test networks and submits input in6 decimals with no USDC choice',async()=>{
    render(<BscBuyPanel active/>);const u=await review();expect(screen.getByRole('option',{name:'USDT'})).toBeInTheDocument();expect(screen.queryByRole('option',{name:'USDC'})).not.toBeInTheDocument();expect(screen.getByText(/Pay testnet USDT on BNB Chain Testnet/)).toBeInTheDocument();
    expect(vi.mocked(bridgeRequest).mock.calls.find(([p,b])=>p==='/api/bsc/buy'&&b)?.[1]).toMatchObject({asset:'USDT',amount:'100000001'});
    await u.click(screen.getByRole('button',{name:'Buy on BNB Chain Testnet'}));const link=await screen.findByRole('link',{name:/Source transaction/});expect(link).toHaveAttribute('href',`https://testnet.bscscan.com/tx/${TX}`);await screen.findByRole('link',{name:/Sepolia processing/});expect(screen.getByRole('link',{name:/Sepolia processing/})).toHaveAttribute('href',`https://sepolia.etherscan.io/tx/${TX}`);
  });
  it('rejects a7-decimal quantity before requesting a quote',async()=>{render(<BscBuyPanel active/>);await userEvent.setup().type(screen.getByLabelText('Amount on BNB Chain Testnet'),'1.0000001');expect(screen.getByRole('button',{name:'Get quote'})).toBeDisabled();expect(vi.mocked(bridgeRequest).mock.calls.filter(([p,b])=>p==='/api/bsc/buy'&&b)).toHaveLength(0);});
  it('requires97 even when the connected wallet reports mainnet56',async()=>{h.chainId=56;render(<BscBuyPanel active/>);await review();expect(screen.getByRole('button',{name:'Switch wallet to BNB Chain Testnet'})).toBeEnabled();expect(screen.getByRole('button',{name:'Buy on BNB Chain Testnet'})).toBeDisabled();});
  it('opens no handoff after unmount while the selected-network alignment is pending',async()=>{
    let release!:()=>void;const pending=new Promise<void>(resolve=>{release=resolve;});const port=h.port as BscWalletPort;vi.mocked(port.assertAligned).mockImplementation(()=>pending);
    const view=render(<BscBuyPanel active/>),u=await review();await u.click(screen.getByRole('button',{name:'Buy on BNB Chain Testnet'}));await waitFor(()=>expect(port.assertAligned).toHaveBeenCalled());view.unmount();await act(async()=>{release();await pending;});expect(port.send).not.toHaveBeenCalled();
  });
});

describe("retired live testnet UI",()=>{
 it("keeps reads and recovery accessible but cannot quote or sign another deposit",async()=>{
  vi.mocked(bridgePurchaseAvailability).mockReturnValue({available:false,message:"New deposits on this route are disabled."});
  render(<BscBuyPanel active/>);await screen.findByText("New deposits on this route are disabled.");await userEvent.setup().type(screen.getByLabelText("Amount on BNB Chain Testnet"),"1");
  expect(screen.getByRole("button",{name:"Get quote"})).toBeDisabled();expect(screen.getByRole("button",{name:"Buy on BNB Chain Testnet"})).toBeDisabled();expect((h.port as BscWalletPort).send).not.toHaveBeenCalled();
 });
});
