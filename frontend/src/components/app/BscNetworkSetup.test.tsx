import {cleanup,render,screen,waitFor} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {ALICE} from "@/test/fixtures/bscBridge";
import {testnetReaders} from "@/test/fixtures/bscTestnet";
import {BscBuyPanel} from "./BscBuyPanel";
const h=vi.hoisted(()=>({request:vi.fn(),connectorId:"io.rabby"}));
vi.mock("wagmi",()=>({useAccount:()=>({address:ALICE,chainId:11155111,connector:{id:h.connectorId,getProvider:async()=>({request:h.request})}})}));
vi.mock("@/lib/bscBuyClient",async original=>({...await original<typeof import("@/lib/bscBuyClient")>(),bridgeRequest:vi.fn(async()=>({bindings:testnetReaders().b}))}));
beforeEach(()=>{localStorage.clear();h.request.mockReset();h.connectorId="io.rabby";vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE","sepolia-bsc-testnet");vi.stubEnv("NEXT_PUBLIC_BSC_TESTNET_WALLET_RPC_URL","https://test-node.bnbchain.org:8545");});
afterEach(()=>{cleanup();vi.unstubAllEnvs();});
describe("Rabby testnet setup UI",()=>{
 it("explains a plain4902 error and exposes the explicit setup action",async()=>{
  h.request.mockRejectedValue({code:4902,message:"unknown chain"});render(<BscBuyPanel active/>);const user=userEvent.setup();await user.click(screen.getByRole("button",{name:"Switch wallet to BNB Chain Testnet"}));expect(await screen.findByRole("alert")).toHaveTextContent(/does not recognize.*97/);
  await user.click(screen.getByText("BNB Chain Testnet setup"));expect(screen.getByText("https://test-node.bnbchain.org:8545/")).toBeVisible();expect(screen.getByRole("button",{name:"Add BNB Chain Testnet to wallet"})).toBeVisible();expect(h.request).toHaveBeenCalledTimes(1);
 });
 it("opens only the explicit add request and stops when the user rejects",async()=>{
  h.request.mockRejectedValue({code:4001});render(<BscBuyPanel active/>);const user=userEvent.setup();await user.click(screen.getByText("BNB Chain Testnet setup"));await user.click(screen.getByRole("button",{name:"Add BNB Chain Testnet to wallet"}));await waitFor(()=>expect(screen.getByRole("alert")).toHaveTextContent(/rejected/));expect(h.request).toHaveBeenCalledTimes(1);expect(h.request.mock.calls[0][0].method).toBe("wallet_addEthereumChain");
 });
 it("keeps WalletConnect setup manual rather than requesting unsupported session methods",async()=>{
  h.connectorId="walletConnect";render(<BscBuyPanel active/>);await userEvent.setup().click(screen.getByText("BNB Chain Testnet setup"));expect(screen.queryByRole("button",{name:"Add BNB Chain Testnet to wallet"})).not.toBeInTheDocument();expect(screen.getByRole("link",{name:/Official network settings/})).toBeVisible();expect(h.request).not.toHaveBeenCalled();
 });
});
