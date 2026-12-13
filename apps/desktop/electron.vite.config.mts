import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'electron-vite';

export default defineConfig({
  main: {},
  preload: {
    build: {
      externalizeDeps: false,
    },
  },
  renderer: {
    plugins: [tailwindcss()],
  },
});
