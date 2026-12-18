import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const entry = (name: string) => fileURLToPath(new URL(name, import.meta.url));

export default defineConfig({
  plugins: [react()],
  // Перелік мов спільний із сервером: один файл, дві збірки
  resolve: { alias: { '@shared': fileURLToPath(new URL('../src', import.meta.url)) } },
  // Застосунок живе за /v1/app — звідти ж вантажаться js і css
  base: '/v1/app/',
  build: {
    outDir: '../public/app',
    emptyOutDir: true,
    // Дві сторінки, одна збірка: спільний код (react, словники, стилі) не дублюється.
    // Адмінку сервер віддає з цього ж каталогу на /v1/admin.
    rollupOptions: { input: { app: entry('index.html'), admin: entry('admin.html') } },
  },
  server: {
    // npm run dev: усі /v1/* запити йдуть у локальний сервіс
    proxy: { '/v1': { target: 'http://127.0.0.1:32032', changeOrigin: true } },
  },
});
