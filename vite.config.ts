import { defineConfig, Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/** Keeps Excalidraw 100% self-hosted (never fetches external esm.sh font URLs). */
function selfHostedFontsOnly(): Plugin {
  return {
    name: 'self-hosted-fonts-only',
    generateBundle(_opts, bundle) {
      for (const item of Object.values(bundle)) {
        if (item.type === 'chunk' && item.code.includes('https://esm.sh/')) {
          item.code = item.code.replace(
            /`https:\/\/esm\.sh\/\$\{[^;]+?\/dist\/prod\/`/g,
            '(window.EXCALIDRAW_ASSET_PATH||new URL("./",location.href).href)'
          );
        }
      }
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [react(), selfHostedFontsOnly()],
  define: { 'process.env.IS_PREACT': JSON.stringify('false') },
  build: {
    target: 'es2020',
    chunkSizeWarningLimit: 4000,
    sourcemap: false,
  },
});
