import {act,cleanup,render,screen,waitFor} from "@testing-library/react";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {BscPositionPanel} from "./BscPositionPanel";
import {ALICE} from "@/test/fixtures/bscBridge";
const h=vi.hoisted(()=>({owner:"0x9999999999999999999999999999999999999999" as `0x${string}`|undefined}));
vi.mock("wagmi",()=>({useAccount:()=>({address:h.owner})}));
vi.mock("@/lib/bscBuyClient",()=>({bridgeRequest:vi.fn()}));
import {bridgeRequest} from "@/lib/bscBuyClient";
beforeEach(()=>{h.owner=ALICE;vi.stubEnv("NEXT_PUBLIC_CROSS_CHAIN_BUY","true");vi.stubEnv("NEXT_PUBLIC_CHAIN_ID","1");vi.mocked(bridgeRequest).mockReset().mockResolvedValue({account:ALICE,balance:"1500000000000000000",value:"1600000000000000000",ethereumBlock:{number:"500"},bscBlock:{number:"600"}});});
afterEach(()=>{cleanup();vi.unstubAllEnvs();vi.useRealTimers();});
describe("BSC position has independent units and Ethereum fee-net valuation",()=>{
  it("stays absent and performs no read while disabled",()=>{vi.stubEnv("NEXT_PUBLIC_CROSS_CHAIN_BUY","false");const {container}=render(<BscPositionPanel/>);expect(container).toBeEmptyDOMElement();expect(bridgeRequest).not.toHaveBeenCalled();});
  it("shows the BSC balance and its separately read USDfr value",async()=>{render(<BscPositionPanel/>);await screen.findByText("1.5 sUSDfr");expect(screen.getByText("1.6 USDfr")).toBeInTheDocument();expect(screen.getByText(/BNB Chain block 600 and Ethereum block 500/)).toBeInTheDocument();});
  it("does not fabricate a wallet position before connection",()=>{h.owner=undefined;render(<BscPositionPanel/>);expect(screen.getByText("Connect to view")).toBeInTheDocument();expect(bridgeRequest).not.toHaveBeenCalled();});
  it("does not show figures when fresh reads fail",async()=>{vi.mocked(bridgeRequest).mockRejectedValue(new Error("offline"));render(<BscPositionPanel/>);await screen.findByText("Read unavailable");expect(screen.queryByText("1.6 USDfr")).not.toBeInTheDocument();});
  it("refuses another wallet's response",async()=>{vi.mocked(bridgeRequest).mockResolvedValue({account:"0x1111111111111111111111111111111111111111",balance:"999999999999999999999999",value:"999999999999999999999999",ethereumBlock:{number:"1"},bscBlock:{number:"2"}});render(<BscPositionPanel/>);await screen.findByText("Read unavailable");expect(screen.queryByText(/999999/)).not.toBeInTheDocument();});
  it("does not retain the previous account's number after a switch",async()=>{const view=render(<BscPositionPanel/>);await screen.findByText("1.5 sUSDfr");h.owner="0x1111111111111111111111111111111111111111";vi.mocked(bridgeRequest).mockRejectedValue(new Error("offline"));view.rerender(<BscPositionPanel/>);await waitFor(()=>expect(screen.queryByText("1.5 sUSDfr")).not.toBeInTheDocument());});
  it("keeps one in-flight position read and cancels polling when unmounted",async()=>{
    vi.useFakeTimers();let finish!:(value:unknown)=>void;const pending=new Promise(resolve=>{finish=resolve;});vi.mocked(bridgeRequest).mockImplementation(()=>pending);
    const view=render(<BscPositionPanel/>);expect(bridgeRequest).toHaveBeenCalledTimes(1);
    await act(async()=>{await vi.advanceTimersByTimeAsync(90_000);});expect(bridgeRequest).toHaveBeenCalledTimes(1);
    const signal=vi.mocked(bridgeRequest).mock.calls[0][2]!;view.unmount();expect(signal.aborted).toBe(true);
    await act(async()=>{finish({account:ALICE,balance:"1",value:"1",ethereumBlock:{number:"1"},bscBlock:{number:"2"}});await pending;await vi.advanceTimersByTimeAsync(90_000);});expect(bridgeRequest).toHaveBeenCalledTimes(1);
  });
  it("settles a failed read after unmount without leaving a polling job",async()=>{
    let fail!:(reason:Error)=>void;const pending=new Promise((_resolve,reject)=>{fail=reject;});vi.mocked(bridgeRequest).mockImplementation(()=>pending);
    const view=render(<BscPositionPanel/>);const signal=vi.mocked(bridgeRequest).mock.calls[0][2]!;view.unmount();expect(signal.aborted).toBe(true);
    await act(async()=>{fail(new Error("offline"));await pending.catch(()=>undefined);});expect(bridgeRequest).toHaveBeenCalledTimes(1);
  });
});
