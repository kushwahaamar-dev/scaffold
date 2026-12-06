import { base, baseSepolia } from 'viem/chains';
import type { Address } from 'viem';

const env = import.meta.env;

const ESCROW_DEFAULT: Record<number, Address | undefined> = {
  [baseSepolia.id]: env.VITE_ESCROW_ADDRESS_SEPOLIA as Address | undefined,
  [base.id]: env.VITE_ESCROW_ADDRESS_MAINNET as Address | undefined,
};

const USDC_DEFAULT: Record<number, Address> = {
  [baseSepolia.id]: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  [base.id]: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
};

export function escrowAddress(chainId: number): Address {
  const addr = ESCROW_DEFAULT[chainId];
  if (!addr) {
    throw new Error(
      `No ScaffoldEscrow address configured for chain ${chainId}. ` +
      `Set VITE_ESCROW_ADDRESS_SEPOLIA after deploying contracts/.`,
    );
  }
  return addr;
}

export function usdcAddress(chainId: number): Address {
  return USDC_DEFAULT[chainId] ?? USDC_DEFAULT[baseSepolia.id];
}

const explorerBase = (chainId: number) =>
  chainId === base.id ? 'https://basescan.org' : 'https://sepolia.basescan.org';

export const explorerTxUrl = (chainId: number, hash: string) => `${explorerBase(chainId)}/tx/${hash}`;
export const explorerAddressUrl = (chainId: number, addr: string) => `${explorerBase(chainId)}/address/${addr}`;
