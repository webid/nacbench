import { isValidEvmAddress } from './codec';
import type { NetworkConfig, TezosWalletState } from './types';

export const TEZOS_WALLET_STORAGE_KEY = 'nacbench:tezosWalletConnected';

export interface TezosBeaconNetworkConfig {
  type: string;
  name: string;
  rpcUrl: string;
}

interface TezosActiveAccount {
  address?: string;
  publicKey?: string;
  walletKey?: string;
}

interface BeaconWalletLike {
  client: {
    getActiveAccount: () => Promise<TezosActiveAccount | undefined>;
  };
  requestPermissions: () => Promise<void>;
  getPKH: () => Promise<string>;
  getPK: () => Promise<string>;
  clearActiveAccount: () => Promise<void>;
}

interface TezosWalletContractLike {
  methodsObject: {
    materialize_alias: (params: {
      0: string;
      1: string;
      2: string | null;
    }) => {
      send: () => Promise<{ opHash: string }>;
    };
  };
}

interface TezosToolkitLike {
  setWalletProvider: (wallet: BeaconWalletLike) => void;
  wallet: {
    at: (address: string) => Promise<TezosWalletContractLike>;
  };
}

interface LoadedTezosSdk {
  TezosToolkit: new (rpcUrl: string) => TezosToolkitLike;
  BeaconWallet: new (options: {
    name: string;
    iconUrl?: string;
    network?: TezosBeaconNetworkConfig;
  }) => BeaconWalletLike;
  NetworkType?: Record<string, string>;
}

let cachedWallet: BeaconWalletLike | null = null;
let cachedNetworkKey: string | null = null;
let sdkLoaderOverride: (() => Promise<LoadedTezosSdk>) | null = null;

function safeGetLocalStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // ignore restricted storage contexts
  }
  return null;
}

export function hasTezosWalletSessionFlag(): boolean {
  const storage = safeGetLocalStorage();
  if (!storage) return false;
  try {
    return storage.getItem(TEZOS_WALLET_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setTezosWalletSessionFlag(): void {
  const storage = safeGetLocalStorage();
  if (!storage) return;
  try {
    storage.setItem(TEZOS_WALLET_STORAGE_KEY, '1');
  } catch {
    // ignore restricted storage contexts
  }
}

export function clearTezosWalletSessionFlag(): void {
  const storage = safeGetLocalStorage();
  if (!storage) return;
  try {
    storage.removeItem(TEZOS_WALLET_STORAGE_KEY);
  } catch {
    // ignore restricted storage contexts
  }
}

/**
 * Resolve the octez.connect Network object for a NACBench network profile.
 * - `previewnet`: uses `NetworkType.TEZOSX_PREVIEWNET` if exported by the installed SDK,
 *   otherwise falls back cleanly to `NetworkType.CUSTOM` with `rpcUrl`.
 * - `shadownet` / `mainnet`: always uses `NetworkType.CUSTOM` targeting the Etherlink/Tezos X
 *   Michelson runtime RPC (never Tezos L1).
 */
export function resolveTezosBeaconNetwork(
  network: NetworkConfig,
  networkTypeEnum?: Record<string, string>,
): TezosBeaconNetworkConfig {
  const customType = networkTypeEnum?.CUSTOM ?? 'custom';
  if (network.id === 'previewnet' && networkTypeEnum?.TEZOSX_PREVIEWNET) {
    return {
      type: networkTypeEnum.TEZOSX_PREVIEWNET,
      name: network.label,
      rpcUrl: network.michelson.rpcUrl,
    };
  }
  return {
    type: customType,
    name: network.label,
    rpcUrl: network.michelson.rpcUrl,
  };
}

export interface BrowserProcessShim {
  env: Record<string, string | undefined>;
  version: string;
  versions: Record<string, string>;
  browser: boolean;
  platform: string;
  argv: string[];
  nextTick: (cb: (...args: unknown[]) => void, ...args: unknown[]) => void;
  cwd: () => string;
  emitWarning: () => void;
}

export async function ensureBrowserPolyfills(
  target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>,
): Promise<void> {
  const g = target as {
    Buffer?: unknown;
    global?: unknown;
    process?: Partial<BrowserProcessShim>;
  };

  if (!g.global) {
    g.global = target;
  }

  const nextTick = (cb: (...args: unknown[]) => void, ...args: unknown[]) => {
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(() => cb(...args));
    } else {
      void Promise.resolve().then(() => cb(...args));
    }
  };

  if (!g.process) {
    g.process = {
      env: {},
      version: 'v20.0.0',
      versions: {},
      browser: true,
      platform: 'browser',
      argv: [],
      nextTick,
      cwd: () => '/',
      emitWarning: () => {},
    };
  } else {
    if (!g.process.env) g.process.env = {};
    if (typeof g.process.version !== 'string') g.process.version = 'v20.0.0';
    if (!g.process.versions) g.process.versions = {};
    if (g.process.browser === undefined) g.process.browser = true;
    if (typeof g.process.nextTick !== 'function') g.process.nextTick = nextTick;
    if (typeof g.process.cwd !== 'function') g.process.cwd = () => '/';
  }

  if (!g.Buffer) {
    const bufferMod = await import('buffer');
    g.Buffer = bufferMod.Buffer;
  }
}

async function loadTezosSdk(): Promise<LoadedTezosSdk> {
  if (sdkLoaderOverride) {
    return sdkLoaderOverride();
  }
  await ensureBrowserPolyfills();
  const [octezMod, walletMod] = await Promise.all([
    import('@tezos-x/octez.js'),
    import('@tezos-x/octez.js-dapp-wallet'),
  ]);
  const networkTypeEnum = (walletMod as unknown as { NetworkType?: Record<string, string> })
    .NetworkType;
  return {
    TezosToolkit: octezMod.TezosToolkit as unknown as LoadedTezosSdk['TezosToolkit'],
    BeaconWallet: walletMod.BeaconWallet as unknown as LoadedTezosSdk['BeaconWallet'],
    NetworkType: networkTypeEnum,
  };
}

async function getOrCreateBeaconWallet(
  network: NetworkConfig,
): Promise<{ wallet: BeaconWalletLike; sdk: LoadedTezosSdk }> {
  const sdk = await loadTezosSdk();
  const netKey = `${network.id}:${network.michelson.rpcUrl}`;
  if (!cachedWallet || cachedNetworkKey !== netKey) {
    const beaconNetwork = resolveTezosBeaconNetwork(network, sdk.NetworkType);
    cachedWallet = new sdk.BeaconWallet({
      name: 'NACBench',
      iconUrl: 'https://nacbench.thetezos.com/favicon.svg',
      network: beaconNetwork,
    });
    cachedNetworkKey = netKey;
  }
  return { wallet: cachedWallet, sdk };
}

function formatWalletLabel(walletKey?: string): string {
  if (!walletKey) return 'Tezos Wallet';
  const cleaned = walletKey.trim();
  if (!cleaned) return 'Tezos Wallet';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/**
 * Interactive Tezos wallet connection via octez.connect (Temple, Kukai, Umami, etc.).
 * Lazy-loads `@tezos-x/octez.js` + `@tezos-x/octez.js-dapp-wallet` only on demand.
 */
export async function connectTezosWallet(network: NetworkConfig): Promise<TezosWalletState> {
  const { wallet } = await getOrCreateBeaconWallet(network);
  await wallet.requestPermissions();

  const active = await wallet.client.getActiveAccount();
  const address = active?.address ?? (await wallet.getPKH());
  let publicKey: string | null = active?.publicKey ?? null;
  if (!publicKey) {
    try {
      publicKey = (await wallet.getPK()) || null;
    } catch {
      publicKey = null;
    }
  }

  if (!address) {
    throw new Error('Tezos wallet returned no active account address.');
  }

  setTezosWalletSessionFlag();

  return {
    address,
    publicKey,
    label: formatWalletLabel(active?.walletKey),
  };
}

/**
 * Silently restore an existing Tezos wallet session on reload.
 * Returns `null` immediately without downloading the SDK if the user has not connected before.
 */
export async function restoreTezosWalletSession(
  network: NetworkConfig,
): Promise<TezosWalletState | null> {
  if (!hasTezosWalletSessionFlag()) {
    return null;
  }

  try {
    const { wallet } = await getOrCreateBeaconWallet(network);
    const active = await wallet.client.getActiveAccount();
    if (!active?.address) {
      clearTezosWalletSessionFlag();
      return null;
    }
    return {
      address: active.address,
      publicKey: active.publicKey ?? null,
      label: formatWalletLabel(active.walletKey),
    };
  } catch {
    return null;
  }
}

/**
 * Clear active Tezos wallet account and persisted session flag.
 */
export async function disconnectTezosWallet(): Promise<void> {
  clearTezosWalletSessionFlag();
  const wallet = cachedWallet;
  cachedWallet = null;
  cachedNetworkKey = null;
  if (wallet) {
    try {
      await wallet.clearActiveAccount();
    } catch {
      // ignore disconnect transport cleanup errors
    }
  }
}

/**
 * Send EVM (0x...) -> Michelson (KT1...) `%materialize_alias` via connected Tezos wallet.
 * Uses `tezos.wallet.at(...)` + `.methodsObject.materialize_alias({ 0: 'ethereum', 1: evmAddr, 2: null })`.
 */
export async function sendMaterializeAliasMichelsonTx(
  network: NetworkConfig,
  evmAddress: string,
): Promise<{ opHash: string }> {
  const trimmed = evmAddress.trim();
  if (!isValidEvmAddress(trimmed)) {
    throw new Error(`Invalid EVM 0x address: '${evmAddress}'`);
  }

  const { wallet, sdk } = await getOrCreateBeaconWallet(network);
  const active = await wallet.client.getActiveAccount();
  if (!active?.address) {
    throw new Error('Connect your Tezos wallet before sending a %materialize_alias operation.');
  }

  const tezos = new sdk.TezosToolkit(network.michelson.rpcUrl);
  tezos.setWalletProvider(wallet);

  const gw = await tezos.wallet.at(network.michelson.evmGateway);
  const op = await gw.methodsObject
    .materialize_alias({
      0: 'ethereum',
      1: trimmed,
      2: null,
    })
    .send();

  return { opHash: op.opHash };
}

export function setTezosSdkLoaderForTests(loader: (() => Promise<LoadedTezosSdk>) | null): void {
  sdkLoaderOverride = loader;
}

export function resetTezosWalletCacheForTests(): void {
  cachedWallet = null;
  cachedNetworkKey = null;
  sdkLoaderOverride = null;
}
