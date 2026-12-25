/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_ESCROW_ADDRESS_SEPOLIA?: string;
  readonly VITE_ESCROW_ADDRESS_MAINNET?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
