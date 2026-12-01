import { isValidEvmAddress } from './codec';
import type { NetworkConfig, TezosWalletState } from './types';

export const TEZOS_WALLET_STORAGE_KEY = 'nacbench:tezosWalletConnected';
export const BEACON_ACTIVE_ACCOUNT_KEY = 'beacon:active-account';

const STALE_STORAGE_PREFIXES = [
  'beacon:',
  'wc@2:',
  'walletconnect',
  'wcm_',
  'octez',
  'nacbench:tezoswallet',
];

export interface TezosBeaconNetworkConfig {
  type: string;
  name: string;
  rpcUrl: string;
}

export interface TezosActiveAccount {
  address?: string;
  publicKey?: string;
  walletKey?: string;
}

export interface BeaconWalletLike {
  client: {
    getActiveAccount: () => Promise<TezosActiveAccount | undefined>;
    subscribeToEvent?: (
      event: string,
      callback: (account?: TezosActiveAccount) => void,
    ) => Promise<void> | void;
    removeAllPeers?: (sendDisconnectToPeers?: boolean) => Promise<void>;
    destroy?: () => Promise<void>;
    updateMetricsStorage?: (payload: unknown) => Promise<void>;
  };
  requestPermissions: () => Promise<void>;
  getPKH: () => Promise<string>;
  getPK: () => Promise<string>;
  clearActiveAccount: () => Promise<void>;
}

interface TezosTransferParamsLike {
  to: string;
  amount: number;
  parameter?: {
    entrypoint: string;
    value: unknown;
  };
}

interface TezosToolkitLike {
  setWalletProvider: (wallet: BeaconWalletLike) => void;
  wallet: {
    transfer: (params: TezosTransferParamsLike) => {
      send: () => Promise<{ opHash: string }>;
    };
  };
}

export interface LoadedTezosSdk {
  TezosToolkit: new (rpcUrl: string) => TezosToolkitLike;
  BeaconWallet: new (options: {
    name: string;
    iconUrl?: string;
    network?: TezosBeaconNetworkConfig;
    enableMetrics?: boolean;
  }) => BeaconWalletLike;
  NetworkType?: Record<string, string>;
  BeaconEvent?: Record<string, string>;
}

export type TezosAccountListener = (wallet: TezosWalletState) => void;

let cachedWallet: BeaconWalletLike | null = null;
let cachedNetworkKey: string | null = null;
let subscribedClient: BeaconWalletLike['client'] | null = null;
let sdkLoaderOverride: (() => Promise<LoadedTezosSdk>) | null = null;
const activeAccountListeners = new Set<TezosAccountListener>();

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

function safeGetSessionStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage;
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

/**
 * True when either our explicit session flag OR an existing `beacon:active-account`
 * entry is stored in localStorage. Keeps fresh visits at 0 lazy SDK downloads while
 * still honoring multi-tab / reload Beacon persistence.
 */
export function hasStoredTezosSession(): boolean {
  if (hasTezosWalletSessionFlag()) return true;
  const storage = safeGetLocalStorage();
  if (!storage) return false;
  try {
    const raw = storage.getItem(BEACON_ACTIVE_ACCOUNT_KEY);
    if (!raw) return false;
    const trimmed = raw.trim();
    return trimmed.length > 0 && trimmed !== 'undefined' && trimmed !== 'null' && trimmed !== '""';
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

function formatWalletLabel(walletKey?: string): string {
  if (!walletKey) return 'Tezos Wallet';
  const cleaned = walletKey.trim();
  if (!cleaned) return 'Tezos Wallet';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function toWalletState(account?: TezosActiveAccount): TezosWalletState {
  if (!account?.address) {
    return { address: null, publicKey: null, label: null };
  }
  return {
    address: account.address,
    publicKey: account.publicKey ?? null,
    label: formatWalletLabel(account.walletKey),
  };
}

function notifyActiveAccount(account?: TezosActiveAccount): void {
  const next = toWalletState(account);
  if (next.address) {
    setTezosWalletSessionFlag();
  }
  for (const listener of Array.from(activeAccountListeners)) {
    listener(next);
  }
}

/**
 * Subscribe to `BeaconEvent.ACTIVE_ACCOUNT_SET` updates (wallet connects, account switches,
 * wallet-initiated disconnects, and cross-tab resets).
 */
export function onTezosActiveAccount(listener: TezosAccountListener): () => void {
  activeAccountListeners.add(listener);
  return () => {
    activeAccountListeners.delete(listener);
  };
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
  const walletAny = walletMod as unknown as {
    NetworkType?: Record<string, string>;
    BeaconEvent?: Record<string, string>;
  };
  return {
    TezosToolkit: octezMod.TezosToolkit as unknown as LoadedTezosSdk['TezosToolkit'],
    BeaconWallet: walletMod.BeaconWallet as unknown as LoadedTezosSdk['BeaconWallet'],
    NetworkType: walletAny.NetworkType,
    BeaconEvent: walletAny.BeaconEvent,
  };
}

function attachClientSafeguards(wallet: BeaconWalletLike, sdk: LoadedTezosSdk): void {
  const client = wallet.client;
  if (!client) return;

  // Silence octez.connect-dapp's internal IndexedDB metrics queue bug ("metrics not found")
  // when telemetry is explicitly disabled via enableMetrics: false.
  if (typeof client.updateMetricsStorage === 'function') {
    client.updateMetricsStorage = () => Promise.resolve();
  }

  // Subscribe synchronously BEFORE DAppClient's constructor microtask emits setActiveAccount()
  // and strictly BEFORE requestPermissions(), preventing ACTIVE_ACCOUNT_SET warnings.
  if (subscribedClient !== client && typeof client.subscribeToEvent === 'function') {
    subscribedClient = client;
    const activeAccountEvent = sdk.BeaconEvent?.ACTIVE_ACCOUNT_SET ?? 'ACTIVE_ACCOUNT_SET';
    void client.subscribeToEvent(activeAccountEvent, (account?: TezosActiveAccount) => {
      notifyActiveAccount(account);
    });
  }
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
      enableMetrics: false,
    });
    cachedNetworkKey = netKey;
    attachClientSafeguards(cachedWallet, sdk);
  }
  return { wallet: cachedWallet, sdk };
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
 * Returns `null` immediately without downloading the SDK if no prior session is stored.
 */
export async function restoreTezosWalletSession(
  network: NetworkConfig,
): Promise<TezosWalletState | null> {
  if (!hasStoredTezosSession()) {
    return null;
  }

  try {
    const { wallet } = await getOrCreateBeaconWallet(network);
    const active = await wallet.client.getActiveAccount();
    if (!active?.address) {
      clearTezosWalletSessionFlag();
      return null;
    }
    setTezosWalletSessionFlag();
    return toWalletState(active);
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
  subscribedClient = null;
  if (wallet) {
    try {
      await wallet.clearActiveAccount();
    } catch {
      // ignore disconnect transport cleanup errors
    }
  }
  notifyActiveAccount(undefined);
}

function isStaleWalletStorageKey(key: string): boolean {
  const lower = key.toLowerCase();
  return STALE_STORAGE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function purgeStorage(storage: Storage | null): number {
  if (!storage) return 0;
  let removed = 0;
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && isStaleWalletStorageKey(k)) {
        keys.push(k);
      }
    }
    for (const k of keys) {
      storage.removeItem(k);
      removed++;
    }
  } catch {
    // ignore storage access errors in restricted contexts
  }
  return removed;
}

async function purgeWalletIndexedDbs(): Promise<void> {
  try {
    const idb = (globalThis as unknown as { indexedDB?: IDBFactory }).indexedDB;
    if (!idb || typeof idb.deleteDatabase !== 'function') return;

    const names = new Set<string>(['beacon', 'WALLET_CONNECT_V2_INDEXED_DB']);
    if (typeof idb.databases === 'function') {
      try {
        const dbs = await idb.databases();
        for (const db of dbs) {
          if (db?.name && /^(beacon|wallet_?connect|wc@)/i.test(db.name)) {
            names.add(db.name);
          }
        }
      } catch {
        // browsers like Firefox may not support indexedDB.databases()
      }
    }

    for (const dbName of names) {
      try {
        idb.deleteDatabase(dbName);
      } catch {
        // non-blocking best-effort cleanup
      }
    }
  } catch {
    // ignore IndexedDB errors in private browsing / SSR
  }
}

/**
 * Full wallet-connection reset for recovering from stale Beacon / WalletConnect pairings:
 * clears active account, removes peers, destroys cached client, purges beacon/wc@2/walletconnect
 * storage entries in localStorage & sessionStorage, and deletes stale Beacon/WC IndexedDB databases.
 */
export async function resetTezosWalletConnection(): Promise<{ clearedKeys: number }> {
  clearTezosWalletSessionFlag();
  const wallet = cachedWallet;
  cachedWallet = null;
  cachedNetworkKey = null;
  subscribedClient = null;

  if (wallet) {
    try {
      await wallet.clearActiveAccount();
    } catch {
      // continue cleanup even if clearActiveAccount fails
    }
    try {
      await wallet.client.removeAllPeers?.(false);
    } catch {
      // continue cleanup even if peer transport is disconnected
    }
    try {
      await wallet.client.destroy?.();
    } catch {
      // continue cleanup
    }
  }

  const clearedLocal = purgeStorage(safeGetLocalStorage());
  const clearedSession = purgeStorage(safeGetSessionStorage());
  await purgeWalletIndexedDbs();

  notifyActiveAccount(undefined);

  return { clearedKeys: clearedLocal + clearedSession };
}

/**
 * Send EVM (0x...) -> Michelson (KT1...) `%materialize_alias` via connected Tezos wallet.
 * Uses `tezos.wallet.transfer(...)` with the exact Micheline parameter directly (avoiding
 * `wallet.at()`, because enshrined gateway KT18oDJJKX... returns HTTP 404 on `/storage`).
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

  const op = await tezos.wallet
    .transfer({
      to: network.michelson.evmGateway,
      amount: 0,
      parameter: {
        entrypoint: 'materialize_alias',
        value: {
          prim: 'Pair',
          args: [
            { string: 'ethereum' },
            { prim: 'Pair', args: [{ string: trimmed }, { prim: 'None' }] },
          ],
        },
      },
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
  subscribedClient = null;
  sdkLoaderOverride = null;
  activeAccountListeners.clear();
}
