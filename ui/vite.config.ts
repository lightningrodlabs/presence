import { defineConfig } from 'vite';
import checker from 'vite-plugin-checker';
import { viteStaticCopy } from 'vite-plugin-static-copy'

// https://vitejs.dev/config/
export default defineConfig({
  resolve: {
    alias: {
      // ...
    },
  },
  plugins: [
    checker({
      typescript: true,
      // eslint: {
      //   lintCommand: 'eslint --ext .ts,.html . --ignore-path .gitignore',
      // },
    }),
    viteStaticCopy({
      targets: [
        {
          src: "icon.png",
          dest: ".",
        },
        {
          src: "public",
          dest: "."
        }
      ]
    })
  ],
  build: {
    // Emit every asset as a file, never a data: URL. Under the default
    // limit (4096 bytes) Vite inlined the signals-media voice worklet as a
    // data:application/javascript URL, which a CSP with script-src 'self'
    // (the stand-alone app, apps/standalone/src-tauri/tauri.conf.json)
    // refuses to load. The only other assets this turned into files are
    // three small woff2 font subsets. Checked by scripts/check-ui-bundle.mjs.
    assetsInlineLimit: 0,
  },
  define: {
    '__APP_VERSION__': JSON.stringify(process.env.npm_package_version),
    // The stand-alone release workflow's build number (the Play versionCode
    // and the TestFlight build), set by the three build workflows; empty in
    // a local build. Shown in the stand-alone About dialog.
    '__APP_BUILD__': JSON.stringify(process.env.PRESENCE_BUILD_NUMBER ?? ''),
}
});
