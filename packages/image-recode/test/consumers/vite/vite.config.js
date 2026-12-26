import { defineConfig } from 'vite';

// `base: './'` so that the build can be served from any folder.
export default defineConfig({ base: './', build: { outDir: 'dist', emptyOutDir: true } });
