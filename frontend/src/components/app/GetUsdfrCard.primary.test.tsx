import {cleanup,render,screen,within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {GetUsdfrCard} from './GetUsdfrCard';
vi.mock('@/config/contracts',()=>({IS_TESTNET:true}));
vi.mock('./BuyUsdfrPanel',()=>({BuyUsdfrPanel:()=>null}));
vi.mock('./MintCard',()=>({MintForm:()=> <div>Sepolia primary mint form</div>}));
vi.mock('./BscBuyPanel',()=>({BscBuyPanel:({mode='buy',active}:{mode?:string;active:boolean})=><div data-testid={`bsc-${mode}`} data-active={active}>BSC {mode}</div>}));
beforeEach(()=>{vi.stubEnv('NEXT_PUBLIC_CHAIN_ID','11155111');vi.stubEnv('NEXT_PUBLIC_BSC_BRIDGE_PROFILE','sepolia-bsc-testnet');vi.stubEnv('NEXT_PUBLIC_CROSS_CHAIN_BUY','true');vi.stubEnv('NEXT_PUBLIC_BSC_PRIMARY_MINT','true');});
afterEach(()=>{cleanup();vi.unstubAllEnvs();});
describe('primary deposit network selection',()=>{
 it('offers BSC under Mint 1:1 while keeping the public Buy tab separate',async()=>{render(<GetUsdfrCard writesEnabled chainOk/>);const u=userEvent.setup();expect(screen.queryByTestId('bsc-mint')).not.toBeInTheDocument();await u.click(screen.getByRole('tab',{name:'Mint 1:1'}));const group=screen.getByRole('group',{name:'Mint deposit network'});await u.click(within(group).getByRole('button',{name:'BNB Chain Testnet'}));expect(await screen.findByTestId('bsc-mint')).toBeVisible();expect(screen.getByTestId('bsc-mint')).toHaveAttribute('data-active','true');expect(screen.queryByTestId('bsc-buy')).not.toBeInTheDocument();await u.click(screen.getByRole('tab',{name:'Buy'}));expect(screen.getByTestId('bsc-mint')).toHaveAttribute('data-active','false');expect(screen.getByTestId('bsc-mint')).not.toBeVisible();});
 it('keeps the Sepolia mint form when the new feature is off',async()=>{vi.stubEnv('NEXT_PUBLIC_BSC_PRIMARY_MINT','false');render(<GetUsdfrCard writesEnabled chainOk/>);await userEvent.setup().click(screen.getByRole('tab',{name:'Mint 1:1'}));expect(screen.getByText('Sepolia primary mint form')).toBeVisible();expect(screen.queryByRole('group',{name:'Mint deposit network'})).not.toBeInTheDocument();expect(screen.queryByTestId('bsc-mint')).not.toBeInTheDocument();});
 it('cannot activate primary BSC minting through a mainnet profile',async()=>{vi.stubEnv('NEXT_PUBLIC_CHAIN_ID','1');vi.stubEnv('NEXT_PUBLIC_BSC_BRIDGE_PROFILE','ethereum-bsc-mainnet');render(<GetUsdfrCard writesEnabled chainOk/>);await userEvent.setup().click(screen.getByRole('tab',{name:'Mint 1:1'}));expect(screen.queryByTestId('bsc-mint')).not.toBeInTheDocument();});
});
