import { defineConfig } from 'vite';

const buildId = process.env.BUILD_ID || new Date().toISOString().slice(5, 16).replace(/[-:T]/g, '');

export default defineConfig({
  define: { __BUILD_ID__: JSON.stringify(buildId) },
  server: { proxy: { '/api': { target: 'http://127.0.0.1:4173' } } },
});
