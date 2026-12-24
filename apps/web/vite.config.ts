import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', assetsInlineLimit: 0, sourcemap: false },
  server: { port: 5173, proxy: { '/api': process.env.WALQUOR_DEV_API ?? 'http://localhost:8080' } },
});
