import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In development the API is proxied, so the browser sees a single origin.
const api = process.env.API_URL || 'http://localhost:3000';

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/auth': api,
      '/rooms': api,
      '/socket.io': { target: api, ws: true },
    },
  },
});
