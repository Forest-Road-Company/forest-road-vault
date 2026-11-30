/** Explicit network identities. These public metadata candidates do not attest deployed protocol bindings. */
import {getAddress, type Chain} from 'viem';
import {bsc, bscTestnet, mainnet, sepolia} from 'viem/chains';

export type BridgeProfileId = 'ethereum-bsc-mainnet' | 'sepolia-bsc-testnet';
export type BridgeChain = 1 | 56 | 97 | 11155111;
export type BridgeNetwork = {
  id: BridgeProfileId;
  testnet: boolean;
  ethereumChainId: 1 | 11155111;
  bscChainId: 56 | 97;
  ethereumEid: 30101 | 40161;
  bscEid: 30102 | 40102;
  ethereum: Chain;
  bsc: Chain;
  ethereumLabel: string;
  bscLabel: string;
  ethereumExplorer: string;
  bscExplorer: string;
};
const MAINNET: BridgeNetwork = {
  id: 'ethereum-bsc-mainnet', testnet: false,
  ethereumChainId: 1, bscChainId: 56, ethereumEid: 30101, bscEid: 30102,
  ethereum: mainnet, bsc, ethereumLabel: 'Ethereum', bscLabel: 'BNB Chain',
  ethereumExplorer: 'https://etherscan.io', bscExplorer: 'https://bscscan.com',
};
const TESTNET: BridgeNetwork = {
  id: 'sepolia-bsc-testnet', testnet: true,
  ethereumChainId: 11155111, bscChainId: 97, ethereumEid: 40161, bscEid: 40102,
  ethereum: sepolia, bsc: bscTestnet, ethereumLabel: 'Sepolia', bscLabel: 'BNB Chain Testnet',
  ethereumExplorer: 'https://sepolia.etherscan.io', bscExplorer: 'https://testnet.bscscan.com',
};

export function bridgeNetworkFor(profile: unknown): BridgeNetwork {
  if (profile === undefined || profile === '' || profile === MAINNET.id) return MAINNET;
  if (profile === TESTNET.id) return TESTNET;
  throw new Error('Unknown BSC bridge profile.');
}
export function getBridgeNetwork(): BridgeNetwork {
  return bridgeNetworkFor(process.env.NEXT_PUBLIC_BSC_BRIDGE_PROFILE);
}

// Official LayerZero/Stargate metadata snapshot, 4 November2026. No runtime RPC defaults.
// Testnet asset support is deliberately USDT-only; an absent USDC route is never filled with mainnet data.
export const TESTNET_ASSETS = {
  endpoint: getAddress('0x6edce65403992e310a62460808c4b910d972f10f'),
  usdc: getAddress('0x2F6F07CDcf3588944Bf4C42aC74ff24bF56e7590'),
  usdt: getAddress('0xF3F2b4815A58152c9BE53250275e8211163268BA'),
  USDT: {
    token: getAddress('0xe37Bdc6F09DAB6ce6E4eBC4d2E72792994Ef3765'),
    pool: getAddress('0xf1b69ee3097c6E8CC6487B7667dB818FeDC7b1a9'),
    ethereumPool: getAddress('0x9D819CcAE96d41d8F775bD1259311041248fF980'),
    ethereumToken: getAddress('0xF3F2b4815A58152c9BE53250275e8211163268BA'),
    decimals: 6,
  },
} as const;
