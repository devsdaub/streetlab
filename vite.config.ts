import { defineConfig } from 'vite';

// ES2022 für top-level await (asynchrones Laden aus IndexedDB beim Start)
export default defineConfig({
  // eigener Cache je Dev-Server, damit parallele Server sich nicht stören
  cacheDir: process.env.VITE_CACHE_DIR ?? 'node_modules/.vite',
  build: { target: 'es2022' },
  esbuild: { target: 'es2022' },
  optimizeDeps: { esbuildOptions: { target: 'es2022' } },
});
