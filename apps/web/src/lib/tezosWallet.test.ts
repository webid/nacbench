import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_FIXTURES, NETWORKS } from './networks';
import {
  BEACON_ACTIVE_ACCOUNT_KEY,
  TEZOS_WALLET_STORAGE_KEY,
  clearTezosWalletSessionFlag,
  connectTezosWallet,
  disconnectTezosWallet,
  ensureBrowserPolyfills,
  hasStoredTezosSession,
  hasTezosWalletSessionFlag,
  onTezosActiveAccount,
  resetTezosWalletCacheForTests,
  resetTezosWalletConnection,
  resolveTezosBeaconNetwork,
  restoreTezosWalletSession,
  sendMaterializeAliasMichelsonTx,
  setTezosSdkLoaderForTests,
  setTezosWalletSessionFlag,
  type TezosActiveAccount,
} from './tezosWallet';

function createMockStorageMap() {
  const map = new Map<string, string>();
  const storage = {
    get length() {
      return map.size;
    },
    key: (idx: number) => Array.from(map.keys())[idx] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
  return { map, storage };
}

function createMockBrowserWindow() {
  const local = createMockStorageMap();
  const session = createMockStorageMap();
  const deletedDbs: string[] = [];

  vi.stubGlobal('window', {
    localStorage: local.storage,
    sessionStorage: session.storage,
  });
  vi.stubGlobal('indexedDB', {
    deleteDatabase: vi.fn((name: string) => {
      deletedDbs.push(name);
      return {};
    }),
    databases: vi.fn(async () => [
      { name: 'beacon', version: 1 },
      { name: 'WALLET_CONNECT_V2_INDEXED_DB', version: 1 },
      { name: 'unrelated_app_db', version: 1 },
    ]),
  });

  return { store: local.map, sessionStore: session.map, deletedDbs };
}

function createMockTezosSdk(opts?: {
  activeAccount?: TezosActiveAccount;
  opHash?: string;
  networkType?: Record<string, string>;
}) {
  let activeAccount = opts?.activeAccount;
  const beaconOptionsHistory: Array<Record<string, unknown>> = [];
  const rpcUrlsHistory: string[] = [];
  const walletAtCalls: string[] = [];
  const materializeArgsHistory: unknown[] = [];
  const callOrder: string[] = [];
  const eventSubscribers = new Map<string, Array<(account?: TezosActiveAccount) => void>>();

  const subscribeToEvent = vi.fn((event: string, cb: (account?: TezosActiveAccount) => void) => {
    callOrder.push(`subscribe:${event}`);
    const list = eventSubscribers.get(event) ?? [];
    list.push(cb);
    eventSubscribers.set(event, list);
  });

  const requestPermissions = vi.fn(async () => {
    callOrder.push('requestPermissions');
    if (!activeAccount) {
      activeAccount = {
        address: DEFAULT_FIXTURES.aliceTz1,
        publicKey: DEFAULT_FIXTURES.alicePubKey,
        walletKey: 'temple',
      };
    }
    for (const cb of eventSubscribers.get('ACTIVE_ACCOUNT_SET') ?? []) {
      cb(activeAccount);
    }
  });
  const getActiveAccount = vi.fn(async () => activeAccount);
  const getPKH = vi.fn(async () => activeAccount?.address ?? '');
  const getPK = vi.fn(async () => activeAccount?.publicKey ?? '');
  const clearActiveAccount = vi.fn(async () => {
    activeAccount = undefined;
  });
  const removeAllPeers = vi.fn(async () => {});
  const destroy = vi.fn(async () => {});
  const originalUpdateMetricsStorage = vi.fn(async () => {
    throw new Error('metrics not found');
  });
  const setWalletProvider = vi.fn();

  let lastClient: {
    updateMetricsStorage: (payload: unknown) => Promise<void>;
  } | null = null;

  class MockBeaconWallet {
    client = {
      getActiveAccount,
      subscribeToEvent,
      removeAllPeers,
      destroy,
      updateMetricsStorage: originalUpdateMetricsStorage,
    };
    requestPermissions = requestPermissions;
    getPKH = getPKH;
    getPK = getPK;
    clearActiveAccount = clearActiveAccount;

    constructor(options: Record<string, unknown>) {
      beaconOptionsHistory.push(options);
      lastClient = this.client;
    }
  }

  class MockTezosToolkit {
    setWalletProvider = setWalletProvider;
    wallet = {
      at: vi.fn(async (address: string) => {
        walletAtCalls.push(address);
        return {
          methodsObject: {
            materialize_alias: vi.fn((params: unknown) => {
              materializeArgsHistory.push(params);
              return {
                send: vi.fn(async () => ({ opHash: opts?.opHash ?? 'opTestMaterializeHash123' })),
              };
            }),
          },
        };
      }),
    };

    constructor(rpcUrl: string) {
      rpcUrlsHistory.push(rpcUrl);
    }
  }

  const loader = vi.fn(async () => ({
    TezosToolkit: MockTezosToolkit,
    BeaconWallet: MockBeaconWallet,
    NetworkType: opts?.networkType ?? { CUSTOM: 'custom' },
    BeaconEvent: { ACTIVE_ACCOUNT_SET: 'ACTIVE_ACCOUNT_SET' },
  }));

  return {
    loader,
    beaconOptionsHistory,
    rpcUrlsHistory,
    walletAtCalls,
    materializeArgsHistory,
    callOrder,
    requestPermissions,
    getActiveAccount,
    subscribeToEvent,
    clearActiveAccount,
    removeAllPeers,
    destroy,
    setWalletProvider,
    getLastClient: () => lastClient,
    emitActiveAccount: (acc?: TezosActiveAccount) => {
      activeAccount = acc;
      for (const cb of eventSubscribers.get('ACTIVE_ACCOUNT_SET') ?? []) {
        cb(acc);
      }
    },
  };
}

describe('tezosWallet — network mapping, ACTIVE_ACCOUNT_SET, lazy restore, reset, and %materialize_alias', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    resetTezosWalletCacheForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetTezosWalletCacheForTests();
  });

  it('maps previewnet to TEZOSX_PREVIEWNET when exported (else CUSTOM) and shadownet/mainnet to CUSTOM with Michelson RPC', () => {
    const previewWithEnum = resolveTezosBeaconNetwork(NETWORKS.previewnet, {
      TEZOSX_PREVIEWNET: 'tezosx-previewnet',
      CUSTOM: 'custom',
    });
    expect(previewWithEnum).toEqual({
      type: 'tezosx-previewnet',
      name: NETWORKS.previewnet.label,
      rpcUrl: NETWORKS.previewnet.michelson.rpcUrl,
    });

    const previewFallback = resolveTezosBeaconNetwork(NETWORKS.previewnet, { CUSTOM: 'custom' });
    expect(previewFallback).toEqual({
      type: 'custom',
      name: NETWORKS.previewnet.label,
      rpcUrl: NETWORKS.previewnet.michelson.rpcUrl,
    });

    const shadownet = resolveTezosBeaconNetwork(NETWORKS.shadownet, {
      TEZOSX_PREVIEWNET: 'tezosx-previewnet',
      CUSTOM: 'custom',
    });
    expect(shadownet).toEqual({
      type: 'custom',
      name: NETWORKS.shadownet.label,
      rpcUrl: NETWORKS.shadownet.michelson.rpcUrl,
    });

    const mainnet = resolveTezosBeaconNetwork(NETWORKS.mainnet, { CUSTOM: 'custom' });
    expect(mainnet).toEqual({
      type: 'custom',
      name: NETWORKS.mainnet.label,
      rpcUrl: NETWORKS.mainnet.michelson.rpcUrl,
    });
  });

  it('skips lazy SDK loading completely on restore when neither session flag nor beacon:active-account is set', async () => {
    createMockBrowserWindow();
    const mock = createMockTezosSdk();
    setTezosSdkLoaderForTests(mock.loader);

    expect(hasTezosWalletSessionFlag()).toBe(false);
    expect(hasStoredTezosSession()).toBe(false);
    const restored = await restoreTezosWalletSession(NETWORKS.previewnet);
    expect(restored).toBeNull();
    // Critical bundle/perf invariant: SDK must NOT be loaded on fresh visits!
    expect(mock.loader).not.toHaveBeenCalled();
  });

  it('silently restores active Tezos account via beacon:active-account or session flag without popup', async () => {
    const env = createMockBrowserWindow();
    const mock = createMockTezosSdk({
      activeAccount: {
        address: 'tz2K1rDmszPuzVQYUcyDFxeSm7ZEJdDvhXx4',
        publicKey: 'sppk7dC1DnZSvCkRYYbkxxxJ2icEZRCk8SJvW1SkdZ3rt4SbreNUMJG',
        walletKey: 'kukai',
      },
    });
    setTezosSdkLoaderForTests(mock.loader);
    env.store.set(BEACON_ACTIVE_ACCOUNT_KEY, 'account-id-1');
    expect(hasStoredTezosSession()).toBe(true);

    const restored = await restoreTezosWalletSession(NETWORKS.previewnet);
    expect(restored).toEqual({
      address: 'tz2K1rDmszPuzVQYUcyDFxeSm7ZEJdDvhXx4',
      publicKey: 'sppk7dC1DnZSvCkRYYbkxxxJ2icEZRCk8SJvW1SkdZ3rt4SbreNUMJG',
      label: 'Kukai',
    });
    expect(mock.getActiveAccount).toHaveBeenCalledTimes(1);
    expect(mock.requestPermissions).not.toHaveBeenCalled();
    expect(env.store.get(TEZOS_WALLET_STORAGE_KEY)).toBe('1');
  });

  it('passes enableMetrics: false, neutralizes updateMetricsStorage, and subscribes ACTIVE_ACCOUNT_SET BEFORE requestPermissions', async () => {
    const env = createMockBrowserWindow();
    const mock = createMockTezosSdk();
    setTezosSdkLoaderForTests(mock.loader);

    const observed: Array<string | null> = [];
    const unsub = onTezosActiveAccount((state) => {
      observed.push(state.address);
    });

    const connected = await connectTezosWallet(NETWORKS.previewnet);
    expect(connected).toEqual({
      address: DEFAULT_FIXTURES.aliceTz1,
      publicKey: DEFAULT_FIXTURES.alicePubKey,
      label: 'Temple',
    });

    expect(mock.beaconOptionsHistory[0]?.enableMetrics).toBe(false);
    expect(mock.callOrder).toEqual(['subscribe:ACTIVE_ACCOUNT_SET', 'requestPermissions']);
    await expect(mock.getLastClient()?.updateMetricsStorage({ test: true })).resolves.toBeUndefined();
    expect(env.store.get(TEZOS_WALLET_STORAGE_KEY)).toBe('1');

    // Wallet-initiated account switch & disconnect propagate cleanly via ACTIVE_ACCOUNT_SET
    mock.emitActiveAccount({
      address: 'tz2K1rDmszPuzVQYUcyDFxeSm7ZEJdDvhXx4',
      publicKey: 'sppk7dC1DnZSvCkRYYbkxxxJ2icEZRCk8SJvW1SkdZ3rt4SbreNUMJG',
      walletKey: 'umami',
    });
    mock.emitActiveAccount(undefined);
    expect(observed).toEqual([
      DEFAULT_FIXTURES.aliceTz1,
      'tz2K1rDmszPuzVQYUcyDFxeSm7ZEJdDvhXx4',
      null,
    ]);

    await disconnectTezosWallet();
    expect(mock.clearActiveAccount).toHaveBeenCalledTimes(1);
    expect(env.store.get(TEZOS_WALLET_STORAGE_KEY)).toBeUndefined();
    clearTezosWalletSessionFlag();
    unsub();
  });

  it('resetTezosWalletConnection clears peers, active account, beacon/wc storage keys, and IndexedDB without touching unrelated keys', async () => {
    const env = createMockBrowserWindow();
    const mock = createMockTezosSdk({
      activeAccount: {
        address: DEFAULT_FIXTURES.aliceTz1,
        publicKey: DEFAULT_FIXTURES.alicePubKey,
        walletKey: 'temple',
      },
    });
    setTezosSdkLoaderForTests(mock.loader);
    setTezosWalletSessionFlag();

    // Seed stale Beacon + WalletConnect keys and unrelated NACBench keys
    env.store.set('beacon:active-account', 'stale-acc');
    env.store.set('beacon:communication-peers-dapp', '[{"id":"p1"}]');
    env.store.set('wc@2:client:0.3:session', '{}');
    env.store.set('walletconnect:session', '{}');
    env.store.set('nacbench:theme', 'dark');
    env.sessionStore.set('beacon:last-selected-wallet', 'temple');
    env.sessionStore.set('keep-me', 'yes');

    await restoreTezosWalletSession(NETWORKS.previewnet);

    const accountChanges: Array<string | null> = [];
    const unsub = onTezosActiveAccount((state) => accountChanges.push(state.address));

    const res = await resetTezosWalletConnection();
    expect(res.clearedKeys).toBeGreaterThanOrEqual(5);

    expect(mock.clearActiveAccount).toHaveBeenCalledTimes(1);
    expect(mock.removeAllPeers).toHaveBeenCalledWith(false);
    expect(mock.destroy).toHaveBeenCalledTimes(1);

    // All stale Beacon / WC / Tezos wallet keys wiped
    expect(env.store.get(TEZOS_WALLET_STORAGE_KEY)).toBeUndefined();
    expect(env.store.get('beacon:active-account')).toBeUndefined();
    expect(env.store.get('beacon:communication-peers-dapp')).toBeUndefined();
    expect(env.store.get('wc@2:client:0.3:session')).toBeUndefined();
    expect(env.store.get('walletconnect:session')).toBeUndefined();
    expect(env.sessionStore.get('beacon:last-selected-wallet')).toBeUndefined();

    // Unrelated app storage preserved
    expect(env.store.get('nacbench:theme')).toBe('dark');
    expect(env.sessionStore.get('keep-me')).toBe('yes');

    // Stale IndexedDB databases targeted for deletion (unrelated DB untouched)
    expect(env.deletedDbs).toContain('beacon');
    expect(env.deletedDbs).toContain('WALLET_CONNECT_V2_INDEXED_DB');
    expect(env.deletedDbs).not.toContain('unrelated_app_db');

    expect(accountChanges).toEqual([null]);
    unsub();
  });

  it('sends %materialize_alias via wallet.at() + methodsObject({ 0: "ethereum", 1: evmAddr, 2: null })', async () => {
    createMockBrowserWindow();
    const mock = createMockTezosSdk({
      activeAccount: {
        address: DEFAULT_FIXTURES.aliceTz1,
        publicKey: DEFAULT_FIXTURES.alicePubKey,
        walletKey: 'temple',
      },
      opHash: 'ooMaterializeOpHashLiveVerified',
    });
    setTezosSdkLoaderForTests(mock.loader);

    // Invalid EVM address rejected before loading SDK
    await expect(
      sendMaterializeAliasMichelsonTx(NETWORKS.previewnet, DEFAULT_FIXTURES.aliceTz1),
    ).rejects.toThrow(/Invalid EVM 0x address/i);
    expect(mock.loader).not.toHaveBeenCalled();

    const evmAddr = DEFAULT_FIXTURES.freeRoutePoolEvm;
    const res = await sendMaterializeAliasMichelsonTx(NETWORKS.previewnet, evmAddr);
    expect(res).toEqual({ opHash: 'ooMaterializeOpHashLiveVerified' });
    expect(mock.rpcUrlsHistory).toEqual([NETWORKS.previewnet.michelson.rpcUrl]);
    expect(mock.setWalletProvider).toHaveBeenCalledTimes(1);
    expect(mock.walletAtCalls).toEqual([NETWORKS.previewnet.michelson.evmGateway]);
    expect(mock.materializeArgsHistory).toEqual([
      {
        0: 'ethereum',
        1: evmAddr,
        2: null,
      },
    ]);
  });

  it('installs global, process (env/version/nextTick/cwd), and Buffer polyfills before SDK load', async () => {
    const fakeBrowserGlobal: Record<string, unknown> = {};

    await ensureBrowserPolyfills(fakeBrowserGlobal);

    expect(fakeBrowserGlobal.global).toBe(fakeBrowserGlobal);
    expect(fakeBrowserGlobal.Buffer).toBeDefined();
    const buf = (fakeBrowserGlobal.Buffer as typeof Buffer).from('tezosx', 'utf8');
    expect(buf.toString('utf8')).toBe('tezosx');

    const proc = fakeBrowserGlobal.process as {
      env: Record<string, unknown>;
      version: string;
      versions: Record<string, unknown>;
      browser: boolean;
      nextTick: (cb: (val: string) => void, val: string) => void;
      cwd: () => string;
    };
    expect(proc.env).toEqual({});
    expect(proc.version).toBe('v20.0.0');
    expect(proc.versions).toEqual({});
    expect(proc.browser).toBe(true);
    expect(proc.cwd()).toBe('/');

    const ticked = await new Promise<string>((resolve) => {
      proc.nextTick((v) => resolve(v), 'ok');
    });
    expect(ticked).toBe('ok');
  });
});
