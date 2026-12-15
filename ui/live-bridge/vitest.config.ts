import { defineConfig } from 'vitest/config';

// The end-to-end test of the live media client. It starts two bridge
// processes with cargo, so it runs only in the Rust shell and is not part of
// `verify`: `nix develop .#irohLiveSpike -c npm run test:live-bridge`.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['live-bridge/**/*.e2e.test.ts'],
    testTimeout: 180_000,
    hookTimeout: 1_200_000,
  },
});
