import {keccak256} from 'viem';
import {parseBindings, TESTNET_PROTOCOL_ROLES} from '@/lib/bscBridge';
import {bridgeNetworkFor} from '@/lib/bscNetworks';
import {CODE, fixtureBindings, FixtureReader} from './bscBridge';

/** Synthetic unit-test deployments only. Never exported into runtime configuration. */
export function testnetBindings() {
  const protocol = {usdfr:'0x9090909090909090909090909090909090909090',vault:'0x9191919191919191919191919191919191919191',compliance:'0x9292929292929292929292929292929292929292',poolManager:'0x9393939393939393939393939393939393939393',v4Quoter:'0x9494949494949494949494949494949494949494'};
  return parseBindings({...fixtureBindings(),profile:'sepolia-bsc-testnet',protocol,protocolCodeHashes:Object.fromEntries(TESTNET_PROTOCOL_ROLES.map(role=>[role,keccak256(CODE)]))},bridgeNetworkFor('sepolia-bsc-testnet'));
}
export function testnetReaders() {
  const b=testnetBindings();
  return {b,e:new FixtureReader(11155111,b),s:new FixtureReader(97,b)};
}
