import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'version-offline-shell',
      closeBundle() {
        const html = readFileSync('dist/index.html', 'utf8');
        // Include dynamically imported scanner/decoder chunks in the offline installation.
        const assets = readdirSync('dist/assets')
          .filter((name) => /\.(?:js|css|wasm)$/u.test(name))
          .sort()
          .map((name) => `/assets/${name}`);
        const version = createHash('sha256')
          .update(html + assets.join('\n'))
          .digest('hex')
          .slice(0, 16);
        const sw = readFileSync('public/sw.js', 'utf8')
          .replace("'__OFFLINE_ASSETS__'", JSON.stringify(assets))
          .replace('einkaufsliste-shell-v1', `einkaufsliste-shell-${version}`);
        writeFileSync('dist/sw.js', sw);
      },
    },
  ],
  build: { outDir: 'dist', sourcemap: false },
  server: { proxy: { '/api': 'http://localhost:8787' } },
});
