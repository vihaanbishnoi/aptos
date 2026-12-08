import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In development, /api goes to replica 1 directly; in Docker, nginx serves /api.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:3001', rewrite: (p) => p.replace(/^\/api/, '') },
      '/replica/api1': { target: 'http://localhost:3001', rewrite: () => '/health' },
      '/replica/api2': { target: 'http://localhost:3002', rewrite: () => '/health' },
    },
  },
});
