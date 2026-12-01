import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_FIXTURES, NETWORKS } from './networks';
import {
  TEZOS_WALLET_STORAGE_KEY,
  clearTezosWalletSessionFlag,
  connectTezosWallet,
  disconnectTezosWallet,
  ensureBrowserPolyfills,
  hasTezosWalletSessionFlag,
  resetTezosWalletCacheForTests,
  resolveTezosBeaconNetwork,
  restoreTezosWalletSession,
  sendMaterializeAliasMichelsonTx,
  setTezosSdkLoaderForTests,
  setTezosWalletSessionFlag,
} from './tezosWallet';

function createMockLocalStorageWindow() {
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };
  vi.stubGlobal('window', { localStorage });
  return { store };
}

function createMockTezosSdk(opts?: {
  activeAccount?: { address?: string; publicKey?: string; walletKey?: string };
  opHash?: string;
  networkType?: Record<string, string>;
}) {
  let activeAccount = opts?.activeAccount;
  const beaconOptionsHistory: unknown[] = [];
  const rpcUrlsHistory: string[] = [];
  const walletAtCalls: string[] = [];
  const materializeArgsHistory: unknown[] = [];

  const requestPermissions = vi.fn(async () => {
    if (!activeAccount) {
      activeAccount = {
        address: DEFAULT_FIXTURES.aliceTz1,
        publicKey: DEFAULT_FIXTURES.alicePubKey,
        walletKey: 'temple',
      };
    }
  });
  const getActiveAccount = vi.fn(async () => activeAccount);
  const getPKH = vi.fn(async () => activeAccount?.address ?? '');
  const getPK = vi.fn(async () => activeAccount?.publicKey ?? '');
  const clearActiveAccount = vi.fn(async () => {
    activeAccount = undefined;
  });
  const setWalletProvider = vi.fn();

  class MockBeaconWallet {
    client = { getActiveAccount };
    requestPermissions = requestPermissions;
    getPKH = getPKH;
    getPK = getPK;
    clearActiveAccount = clearActiveAccount;

    constructor(options: unknown) {
      beaconOptionsHistory.push(options);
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
  }));

  return {
    loader,
    beaconOptionsHistory,
    rpcUrlsHistory,
    walletAtCalls,
    materializeArgsHistory,
    requestPermissions,
    getActiveAccount,
    clearActiveAccount,
    setWalletProvider,
  };
}

describe('tezosWallet — network mapping, lazy restore, disconnect, and %materialize_alias', () => {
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

  it('skips lazy SDK loading completely on restore when localStorage session flag is unset', async () => {
    createMockLocalStorageWindow();
    const mock = createMockTezosSdk();
    setTezosSdkLoaderForTests(mock.loader);

    expect(hasTezosWalletSessionFlag()).toBe(false);
    const restored = await restoreTezosWalletSession(NETWORKS.previewnet);
    expect(restored).toBeNull();
    // Critical bundle/perf invariant: SDK must NOT be loaded on fresh visits!
    expect(mock.loader).not.toHaveBeenCalled();
  });

  it('silently restores active Tezos account on reload when session flag is set (no permission popup)', async () => {
    const env = createMockLocalStorageWindow();
    const mock = createMockTezosSdk({
      activeAccount: {
        address: 'tz2K1rDmszPuzVQYUcyDFxeSm7ZEJdDvhXx4',
        publicKey: 'sppk7dC1DnZSvCkRYYbkxxxJ2icEZRCk8SJvW1SkdZ3rt4SbreNUMJG',
        walletKey: 'kukai',
      },
    });
    setTezosSdkLoaderForTests(mock.loader);
    setTezosWalletSessionFlag();
    expect(env.store.get(TEZOS_WALLET_STORAGE_KEY)).toBe('1');

    const restored = await restoreTezosWalletSession(NETWORKS.previewnet);
    expect(restored).toEqual({
      address: 'tz2K1rDmszPuzVQYUcyDFxeSm7ZEJdDvhXx4',
      publicKey: 'sppk7dC1DnZSvCkRYYbkxxxJ2icEZRCk8SJvW1SkdZ3rt4SbreNUMJG',
      label: 'Kukai',
    });
    expect(mock.getActiveAccount).toHaveBeenCalledTimes(1);
    expect(mock.requestPermissions).not.toHaveBeenCalled();
  });

  it('connects interactively, persists flag, and clears active account + flag on disconnect', async () => {
    const env = createMockLocalStorageWindow();
    const mock = createMockTezosSdk();
    setTezosSdkLoaderForTests(mock.loader);

    const connected = await connectTezosWallet(NETWORKS.previewnet);
    expect(connected).toEqual({
      address: DEFAULT_FIXTURES.aliceTz1,
      publicKey: DEFAULT_FIXTURES.alicePubKey,
      label: 'Temple',
    });
    expect(mock.requestPermissions).toHaveBeenCalledTimes(1);
    expect(env.store.get(TEZOS_WALLET_STORAGE_KEY)).toBe('1');

    await disconnectTezosWallet();
    expect(mock.clearActiveAccount).toHaveBeenCalledTimes(1);
    expect(env.store.get(TEZOS_WALLET_STORAGE_KEY)).toBeUndefined();
    clearTezosWalletSessionFlag();
  });

  it('sends %materialize_alias via wallet.at() + methodsObject({ 0: "ethereum", 1: evmAddr, 2: null })', async () => {
    createMockLocalStorageWindow();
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
