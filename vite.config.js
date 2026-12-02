import {defineConfig} from 'vite';
import vue from '@vitejs/plugin-vue';
import {existsSync, readFileSync} from 'node:fs';
import {resolve, extname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spaOfficialAssets} from './publication-manifest.mjs';

const root = fileURLToPath(new URL('./', import.meta.url));
const ALLOWED_OFFICIAL = new Set(spaOfficialAssets);
const MIME = {
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function serveOfficialAssets() {
  return {
    name: 'serve-official-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const rel = (req.url || '').split('?')[0].replace(/^\/+/, '');
        if (!ALLOWED_OFFICIAL.has(rel)) return next();
        const candidate = resolve(root, 'official', rel);
        if (!existsSync(candidate)) return next();
        let data = readFileSync(candidate);
        if (rel.endsWith('.css')) {
          data = Buffer.from(data.toString('utf8').replaceAll('/fonts/', '../fonts/'));
        }
        res.setHeader('Content-Type', MIME[extname(candidate)] || 'application/octet-stream');
        res.end(data);
      });
    }
  };
}

export default defineConfig({
  base: './',
  plugins: [vue(), serveOfficialAssets()],
  build: {
    outDir: '.vite-dist',
    emptyOutDir: true,
    assetsDir: 'assets'
  }
});
