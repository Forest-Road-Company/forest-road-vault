import {cleanup,render,screen} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {GetUsdfrCard} from "./GetUsdfrCard";
const h=vi.hoisted(()=>({testnet:false}));
vi.mock("@/config/contracts",()=>({get IS_TESTNET(){return h.testnet;}}));
vi.mock("./BuyUsdfrPanel",()=>({BuyUsdfrPanel:({active}:{active:boolean})=><div data-testid="ethereum-buy" data-active={active}>Ethereum purchase</div>}));
vi.mock("./MintCard",()=>({MintForm:()=><div>Primary mint form</div>}));
vi.mock("./BscBuyPanel",()=>({BscBuyPanel:({active}:{active:boolean})=><div data-testid="bsc-buy" data-active={active}>BNB Chain purchase</div>}));
beforeEach(()=>{h.testnet=false;vi.stubEnv("NEXT_PUBLIC_CHAIN_ID","1");vi.stubEnv("NEXT_PUBLIC_CROSS_CHAIN_BUY","true");});
afterEach(()=>{cleanup();vi.unstubAllEnvs();});
describe("Get USDfr integrates the optional BSC path without replacing Ethereum",()=>{
  it("exposes the selected testnet route with explicit testnet labels only when opted in",async()=>{
    h.testnet=true;vi.stubEnv("NEXT_PUBLIC_CHAIN_ID","11155111");vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE","sepolia-bsc-testnet");render(<GetUsdfrCard chainOk writesEnabled/>);
    expect(screen.getByRole("button",{name:"Sepolia"})).toBeVisible();await userEvent.setup().click(screen.getByRole("button",{name:"BNB Chain Testnet"}));expect(screen.getByTestId("bsc-buy")).toBeVisible();
  });
  it("keeps the original card and chain choices when disabled",()=>{vi.stubEnv("NEXT_PUBLIC_CROSS_CHAIN_BUY","false");render(<GetUsdfrCard chainOk writesEnabled/>);expect(screen.getByText("Get USDfr")).toBeInTheDocument();expect(screen.queryByRole("button",{name:"BNB Chain"})).not.toBeInTheDocument();expect(screen.queryByTestId("bsc-buy")).not.toBeInTheDocument();});
  it("starts on Ethereum, switches BSC output and keeps both flows mounted",async()=>{render(<GetUsdfrCard chainOk writesEnabled/>);expect(screen.getByTestId("ethereum-buy")).toBeVisible();expect(screen.queryByTestId("bsc-buy")).not.toBeInTheDocument();const user=userEvent.setup();await user.click(screen.getByRole("button",{name:"BNB Chain"}));expect(screen.getByText("Get sUSDfr")).toBeInTheDocument();expect(screen.getByTestId("bsc-buy")).toHaveAttribute("data-active","true");expect(screen.getByTestId("ethereum-buy")).not.toBeVisible();await user.click(screen.getByRole("button",{name:"Ethereum"}));expect(screen.getByTestId("ethereum-buy")).toBeVisible();expect(screen.getByTestId("bsc-buy")).not.toBeVisible();});
  it("keeps the KYC mint tab separate and deactivates hidden buy flows",async()=>{render(<GetUsdfrCard chainOk writesEnabled/>);const user=userEvent.setup();await user.click(screen.getByRole("button",{name:"BNB Chain"}));await user.click(screen.getByRole("tab",{name:"Mint 1:1"}));expect(screen.getByText("Primary mint form")).toBeVisible();expect(screen.getByTestId("bsc-buy")).toHaveAttribute("data-active","false");expect(screen.getByText("Get USDfr")).toBeInTheDocument();});
  it("never enables a BSC mainnet route in a testnet build",()=>{h.testnet=true;vi.stubEnv("NEXT_PUBLIC_CHAIN_ID","11155111");render(<GetUsdfrCard chainOk writesEnabled/>);expect(screen.queryByRole("button",{name:"BNB Chain"})).not.toBeInTheDocument();expect(screen.getByText("Buy available on Ethereum mainnet")).toBeInTheDocument();});
  it("leaves selection unchanged for unrelated tab keys",async()=>{
    render(<GetUsdfrCard chainOk writesEnabled/>);const tab=screen.getByRole("tab",{name:"Buy"});tab.focus();await userEvent.setup().keyboard("x");
    expect(tab).toHaveAttribute("aria-selected","true");expect(screen.getByTestId("ethereum-buy")).toBeVisible();expect(screen.queryByTestId("bsc-buy")).not.toBeInTheDocument();
  });
});
