import {act,cleanup,renderHook,waitFor} from "@testing-library/react";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import type {Address} from "viem";
import type {BscAsset} from "./bscBridge";
import {useBscTokenBalance} from "./useBscTokenBalance";
const h=vi.hoisted(()=>({read:vi.fn()}));
vi.mock("@/lib/bscBuyClient",()=>({readBscTokenBalance:h.read}));
const ALICE="0x1111111111111111111111111111111111111111" as Address;
const BOB="0x2222222222222222222222222222222222222222" as Address;
function deferred(){let resolve!:(n:bigint)=>void;const promise=new Promise<bigint>(r=>{resolve=r;});return {promise,resolve};}
const initial={owner:ALICE as Address|undefined,asset:"USDT" as BscAsset,active:true,refreshKey:""};
beforeEach(()=>{vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE","sepolia-bsc-testnet");h.read.mockReset().mockResolvedValue(99_000_000n);});
afterEach(()=>{cleanup();vi.useRealTimers();vi.unstubAllEnvs();});
describe("source token balance ownership and refresh",()=>{
 it("does not read a disconnected or hidden panel",()=>{const x=renderHook(p=>useBscTokenBalance(p.owner,p.asset,p.active,p.refreshKey),{initialProps:{...initial,owner:undefined}});expect(x.result.current.status).toBe("disconnected");x.rerender({...initial,active:false,owner:undefined});expect(h.read).not.toHaveBeenCalled();});
 it("uses the source account and asset without a wallet request",async()=>{const x=renderHook(()=>useBscTokenBalance(ALICE,"USDT",true,""));await waitFor(()=>expect(x.result.current.balance).toBe(99_000_000n));expect(h.read).toHaveBeenCalledWith(ALICE,"USDT",expect.any(AbortSignal));});
 it("hides the prior account balance immediately and rejects a late old response",async()=>{const old=deferred(),next=deferred();h.read.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);const x=renderHook(p=>useBscTokenBalance(p.owner,p.asset,p.active,p.refreshKey),{initialProps:initial});const signal=h.read.mock.calls[0][2] as AbortSignal;x.rerender({...initial,owner:BOB});expect(signal.aborted).toBe(true);expect(x.result.current.balance).toBeUndefined();await act(async()=>{next.resolve(7_000_000n);});expect(x.result.current.balance).toBe(7_000_000n);await act(async()=>{old.resolve(99_000_000n);});expect(x.result.current.balance).toBe(7_000_000n);});
 it("does not label a prior asset balance as the new token",async()=>{const next=deferred();h.read.mockResolvedValueOnce(99n).mockReturnValueOnce(next.promise);const x=renderHook(p=>useBscTokenBalance(p.owner,p.asset,p.active,p.refreshKey),{initialProps:initial});await waitFor(()=>expect(x.result.current.balance).toBe(99n));x.rerender({...initial,asset:"USDC"});expect(x.result.current.balance).toBeUndefined();expect(h.read.mock.lastCall?.[1]).toBe("USDC");await act(async()=>{next.resolve(4n);});expect(x.result.current.balance).toBe(4n);});
 it("cancels pending reads when the panel hides",async()=>{const pending=deferred();h.read.mockReturnValue(pending.promise);const x=renderHook(p=>useBscTokenBalance(p.owner,p.asset,p.active,p.refreshKey),{initialProps:initial});const signal=h.read.mock.calls[0][2] as AbortSignal;x.rerender({...initial,active:false});expect(signal.aborted).toBe(true);await act(async()=>{pending.resolve(99n);});expect(x.result.current.balance).toBeUndefined();expect(x.result.current.status).toBe("inactive");});
 it("refreshes after a bridge status change",async()=>{const x=renderHook(p=>useBscTokenBalance(p.owner,p.asset,p.active,p.refreshKey),{initialProps:initial});await waitFor(()=>expect(x.result.current.balance).toBe(99_000_000n));h.read.mockResolvedValue(98_000_000n);x.rerender({...initial,refreshKey:"source-received"});await waitFor(()=>expect(x.result.current.balance).toBe(98_000_000n));});
 it("refreshes the current source balance periodically",async()=>{vi.useFakeTimers();const x=renderHook(()=>useBscTokenBalance(ALICE,"USDT",true,""));await act(async()=>{await Promise.resolve();});expect(x.result.current.balance).toBe(99_000_000n);h.read.mockResolvedValue(98_000_000n);await act(async()=>{await vi.advanceTimersByTimeAsync(15_000);});expect(x.result.current.balance).toBe(98_000_000n);expect(h.read).toHaveBeenCalledTimes(2);});
});
