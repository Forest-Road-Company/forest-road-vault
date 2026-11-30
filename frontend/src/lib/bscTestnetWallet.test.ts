import {decodeFunctionData,encodeFunctionData,toHex,type Address,type Hex} from 'viem';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {BRIDGE_VIEW_ABI} from './bscBridge';
import {TESTNET_ASSETS} from './bscNetworks';
import {bscReadClient,bscWalletPort,switchToBsc,verifyApprovalHash} from './bscBuyClient';
import {BscSubmissionError,browserBscJournal,recoverIntentQuote,submitBscBuy,type BscWalletPort} from './bscBuyWallet';
import {prepareBscBuy} from './bscBuyQuote';
import {ALICE,NOW,browserQuote,fixtureBindings} from '@/test/fixtures/bscBridge';
import {testnetReaders} from '@/test/fixtures/bscTestnet';
const TX=`0x${'ab'.repeat(32)}` as Hex,BLOCK=`0x${'cd'.repeat(32)}` as Hex;
const token=TESTNET_ASSETS.USDT;
let readChain='0x61',receiptHash=TX,blockHash=BLOCK;
const block=(number='0x80')=>({number,hash:blockHash,parentHash:BLOCK,nonce:'0x0000000000000000',sha3Uncles:BLOCK,logsBloom:`0x${'00'.repeat(256)}`,transactionsRoot:BLOCK,stateRoot:BLOCK,receiptsRoot:BLOCK,miner:ALICE,difficulty:'0x0',totalDifficulty:'0x0',gasLimit:'0x1c9c380',gasUsed:'0x0',size:'0x1',timestamp:toHex(NOW/1000),uncles:[],transactions:[],baseFeePerGas:'0x1',mixHash:BLOCK});
beforeEach(()=>{
  vi.stubEnv('NEXT_PUBLIC_BSC_BRIDGE_PROFILE','sepolia-bsc-testnet');readChain='0x61';receiptHash=TX;blockHash=BLOCK;vi.spyOn(Date,'now').mockReturnValue(NOW);
  vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{
    const {method,params}=JSON.parse(init?.body as string);let result:unknown;
    if(method==='eth_chainId')result=readChain;
    else if(method==='eth_getCode')result='0x';
    else if(method==='eth_blockNumber')result='0x80';
    else if(method==='eth_getBlockByNumber')result=block(params[0]==='latest'?undefined:params[0]);
    else if(method==='eth_getTransactionReceipt')result={transactionHash:receiptHash,transactionIndex:'0x0',blockNumber:'0x64',blockHash:BLOCK,from:ALICE,to:token.token,contractAddress:null,status:'0x1',type:'0x0',gasUsed:'0x5208',cumulativeGasUsed:'0x5208',effectiveGasPrice:'0x1',logs:[],logsBloom:`0x${'00'.repeat(256)}`};
    else if(method==='eth_getTransactionByHash')result={hash:TX,from:ALICE,to:token.token,input:encodeFunctionData({abi:BRIDGE_VIEW_ABI,functionName:'approve',args:[token.pool,1_000_000n]}),value:'0x0',nonce:'0x1',gas:'0x5208',gasPrice:'0x1',blockHash:BLOCK,blockNumber:'0x64',transactionIndex:'0x0',type:'0x0',v:'0x1',r:'0x1',s:'0x1',chainId:'0x61'};
    else throw new Error(`Unexpected test read ${method}`);
    return new Response(JSON.stringify({result}),{headers:{'content-type':'application/json'}});
  }));
});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();});
const provider=()=>({request:vi.fn(async({method}:{method:string;params?:readonly unknown[]})=>method==='eth_chainId'?'0x61':method==='eth_accounts'?[ALICE]:method==='eth_sendTransaction'?TX:null)});
describe('actual selected-chain wallet adapter',()=>{
  it('switches and reads97 without requesting or adding a mainnet RPC',async()=>{
    const p=provider();await switchToBsc(p);expect(p.request.mock.calls[0][0]).toEqual({method:'wallet_switchEthereumChain',params:[{chainId:'0x61'}]});expect(await bscReadClient().getChainId()).toBe(97);expect(vi.mocked(fetch).mock.calls[0][0]).toBe('/api/bsc/buy/read');
  });
  it('sends exactly once with chain97 and the selected testnet token',async()=>{
    const p=provider(),handoff=vi.fn();expect(await bscWalletPort(p,ALICE,'USDT').send(token.token,'0x1234',0n,handoff)).toBe(TX);expect(handoff).toHaveBeenCalledOnce();
    expect(p.request.mock.calls.filter(([r])=>r.method==='eth_sendTransaction')).toEqual([[{method:'eth_sendTransaction',params:[{chainId:'0x61',from:ALICE,to:token.token,data:'0x1234',value:'0x0'}]}]]);
  });
  it('rejects a mainnet wallet before opening a send',async()=>{
    const p=provider();p.request.mockImplementation(async({method})=>method==='eth_chainId'?'0x38':[ALICE]);await expect(bscWalletPort(p,ALICE,'USDT').send(token.pool,'0x1234',1n,vi.fn())).rejects.toThrow(/Testnet/);expect(p.request.mock.calls.some(([r])=>r.method==='eth_sendTransaction')).toBe(false);
  });
  it('verifies approvals in6 source decimals against the testnet spender',async()=>{await expect(verifyApprovalHash(TX,ALICE,'USDT',1_000_000n)).resolves.toBeUndefined();await expect(verifyApprovalHash(TX,ALICE,'USDT',10n**18n)).rejects.toThrow(/does not match/);});
  it('retains approval hash, block and selected-network checks',async()=>{
    const port=bscWalletPort(provider(),ALICE,'USDT');expect(await port.waitApproval(TX)).toBe(true);
    readChain='0x38';await expect(port.waitApproval(TX)).rejects.toThrow(/network changed/);readChain='0x61';receiptHash=`0x${'ef'.repeat(32)}`;await expect(port.waitApproval(TX)).rejects.toThrow(/requested transaction/);
  });
});
describe('testnet intent retains audited safety mechanisms',()=>{
  it('preserves a known approval on nested4001 read failure and prevents another buy',async()=>{
    const x=testnetReaders(),input={account:ALICE,asset:'USDT' as const,route:'direct' as const,amount:100_000_000n,slippageBps:5n},quote=browserQuote(await prepareBscBuy(x.b,input,x.e,x.s,()=>NOW));
    const store=new Map<string,string>(),storage={getItem:(k:string)=>store.get(k)??null,setItem:(k:string,v:string)=>{store.set(k,v);}};const journal=browserBscJournal(storage,x.b,ALICE);
    const port:BscWalletPort={nonce:vi.fn().mockResolvedValue(7n),assertAccountAndChain:vi.fn(async()=>{}),assertAligned:vi.fn(async()=>{}),tokenBalance:vi.fn(async()=>input.amount),nativeBalance:vi.fn(async()=>quote.nativeFee+1n),allowance:vi.fn(async()=>0n),simulate:vi.fn(async()=>{}),send:vi.fn(async(_to:Address,data:Hex,_value:bigint,before:()=>void)=>{expect(decodeFunctionData({abi:BRIDGE_VIEW_ABI,data}).args).toEqual([token.pool,100_000_000n]);before();return TX;}),waitApproval:vi.fn(async()=>{throw {cause:{code:4001}};})};
    const args={bindings:x.b,input,quote,port,journal,isCurrent:()=>true,clock:()=>NOW};await expect(submitBscBuy(args)).rejects.toBeInstanceOf(BscSubmissionError);expect(journal.load()).toMatchObject({phase:'approval-submitted',approvalHash:TX,profile:'sepolia-bsc-testnet'});
    expect(()=>recoverIntentQuote({...journal.load()!,profile:undefined},x.b)).toThrow(/network changed/);expect(()=>recoverIntentQuote(journal.load()!,fixtureBindings())).toThrow(/network changed/);expect(()=>journal.save({...journal.load()!,profile:undefined})).toThrow(/different wallet or deployment/);
    const raw=JSON.parse([...store.values()][0]);raw.profile='unknown';storage.setItem([...store.keys()][0],JSON.stringify(raw));expect(()=>journal.load()).toThrow(/network is invalid/);raw.profile='sepolia-bsc-testnet';storage.setItem([...store.keys()][0],JSON.stringify(raw));await expect(submitBscBuy(args)).rejects.toThrow(/earlier bridge intent/);expect(port.send).toHaveBeenCalledOnce();
    expect(browserBscJournal(storage,fixtureBindings(),ALICE).load()).toMatchObject({phase:'approval-submitted',approvalHash:TX});
  });
});
