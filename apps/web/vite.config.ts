import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  define: {
    global: 'globalThis',
  },
  resolve: {
    alias: {
      buffer: 'buffer',
      crypto: 'crypto-browserify',
      stream: 'readable-stream',
    },
  },
  server: {
    port: 5173,
    strictPort: false,
  },
  build: {
    target: 'es2022',
    sourcemap: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (
            id.includes('@tezos-x/') ||
            id.includes('@walletconnect/') ||
            id.includes('libsodium') ||
            id.includes('crypto-browserify') ||
            id.includes('readable-stream') ||
            id.includes('hash-base') ||
            id.includes('node_modules/buffer/')
          ) {
            return 'tezos-wallet-sdk';
          }
        },
      },
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
