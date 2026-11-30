import {cleanup,render,screen} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {NetworkBanner} from "./NetworkBanner";
const h=vi.hoisted(()=>({chainId:56,connected:true,switch:vi.fn()}));
vi.mock("wagmi",()=>({useAccount:()=>({isConnected:h.connected,chainId:h.chainId}),useSwitchChain:()=>({switchChain:h.switch,isPending:false,error:null})}));
vi.mock("@/config/contracts",()=>({NETWORK_NAME:"Ethereum"}));
vi.mock("@/lib/wagmi",()=>({EXPECTED_CHAIN:{id:1}}));
beforeEach(()=>{h.chainId=56;h.connected=true;vi.stubEnv("NEXT_PUBLIC_CHAIN_ID","1");vi.stubEnv("NEXT_PUBLIC_CROSS_CHAIN_BUY","true");h.switch.mockReset();});
afterEach(()=>{cleanup();vi.unstubAllEnvs();});
describe("BSC wallet context remains separate from Ethereum operations",()=>{
  it("recognizes97 only for the explicitly selected testnet purchase context",()=>{
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID","11155111");vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE","sepolia-bsc-testnet");h.chainId=97;const view=render(<NetworkBanner bscBuyContext/>);expect(screen.getByText("BNB Chain Testnet connected.")).toBeInTheDocument();expect(screen.getByText(/Sepolia minting/)).toBeInTheDocument();h.chainId=56;view.rerender(<NetworkBanner bscBuyContext/>);expect(screen.getByText("Wrong network.")).toBeInTheDocument();
  });
  it("explains which operations still need Ethereum",async()=>{render(<NetworkBanner bscBuyContext/>);expect(screen.getByText("BNB Chain connected.")).toBeInTheDocument();expect(screen.getByText(/Ethereum minting, staking and redemption need/)).toBeInTheDocument();await userEvent.setup().click(screen.getByRole("button",{name:"Switch to Ethereum"}));expect(h.switch).toHaveBeenCalledWith({chainId:1},expect.anything());});
  it("retains Ethereum-only guidance on the curator and points surfaces",()=>{render(<NetworkBanner/>);expect(screen.getByText("Wrong network.")).toBeInTheDocument();expect(screen.queryByText(/purchase route below/)).not.toBeInTheDocument();});
  it("preserves the old wrong-network behavior with BSC disabled",()=>{vi.stubEnv("NEXT_PUBLIC_CROSS_CHAIN_BUY","false");render(<NetworkBanner/>);expect(screen.getByText("Wrong network.")).toBeInTheDocument();});
  it("has no warning on the expected chain or without a wallet",()=>{h.chainId=1;const view=render(<NetworkBanner/>);expect(view.container).toBeEmptyDOMElement();h.connected=false;view.rerender(<NetworkBanner/>);expect(view.container).toBeEmptyDOMElement();});
});
