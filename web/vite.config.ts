import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    // Listen on all interfaces so a phone can reach the dev server. A phone's
    // browser only gives the microphone to an HTTPS page, so use a private
    // tunnel (see "Running locally" in the README). Not a public one: the app
    // has no login yet, and anyone with the address could spend on it.
    host: true,
    port: 5173,
    proxy: {
      '/api': 'http://localhost:8080',
      '/ws': { target: 'ws://localhost:8080', ws: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});
