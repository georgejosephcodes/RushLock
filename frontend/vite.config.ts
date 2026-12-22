import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { checkoutRelay } from './dev/checkoutRelay';

const target = process.env.API_ORIGIN ?? 'http://localhost:8080';

export default defineConfig({
  plugins: [react(), checkoutRelay(target)],
  server: {
    proxy: {
      '/api': target,
      '/health': target,
      '/socket.io': { target, ws: true },
    },
    // The reservation page shows the backend's own Lua file.
    fs: { allow: ['.', '../backend/src/scripts'] },
  },
});
