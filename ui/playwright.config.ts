import { defineConfig, devices } from '@playwright/test';

// Layout harness only. Spins up the Vite dev server on a fixed port and drives
// /harness/layout-harness.html at controlled viewport sizes.
const PORT = 5599;

export default defineConfig({
  testDir: './harness',
  testMatch: '**/*.spec.ts',
  outputDir: './harness/__results__',
  fullyParallel: false,
  reporter: [['list']],
  timeout: 60_000,
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 800, height: 800 },
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: {
          args: [
            // OverlayScrollbar off: classic, space-stealing scrollbars (like
            // Linux hc-spin), so the forceScroll probe can reproduce the
            // width-steal that broke flex-wrap.
            // WebRtcHideLocalIpsWithMdns off: real host addresses in ICE
            // candidates. With the default (mDNS names) a fresh
            // RTCPeerConnection's gathering stalls now and then in the
            // headless browser: no candidates, ICE stays `new` (seen
            // 2026-11-26 in early-offer.spec.ts, 2 runs in 8; 0 in 10 with
            // this off). An artifact of the environment, not of the code.
            '--disable-features=OverlayScrollbar,WebRtcHideLocalIpsWithMdns',
            // A fake microphone with no permission prompt, for the harnesses
            // that run MicSource against real getUserMedia (system-audio-mix).
            '--use-fake-device-for-media-stream',
            '--use-fake-ui-for-media-stream',
          ],
        },
      },
    },
  ],
  webServer: {
    command: `npx vite --port ${PORT} --strictPort --clearScreen false`,
    url: `http://localhost:${PORT}/harness/layout-harness.html`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
