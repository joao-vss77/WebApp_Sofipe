import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';

/**
 * Em desenvolvimento (`npm run dev`) o Vite não executa as funções da pasta api/,
 * então POST /api/lead dava 404 e nada era salvo. Este plugin roda api/lead.js
 * dentro do servidor do Vite, imitando o req/res da Vercel.
 */
function apiDev(env) {
  return {
    name: 'sofipe-api-dev',
    apply: 'serve',
    configureServer(server) {
      for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'ALLOWED_ORIGINS']) {
        if (env[k] && !process.env[k]) process.env[k] = env[k];
      }
      server.middlewares.use('/api/lead', async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        try { req.body = raw ? JSON.parse(raw) : undefined; } catch { req.body = raw; }
        res.status = (code) => { res.statusCode = code; return res; };
        res.json = (obj) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); return res; };
        try {
          const { default: handler } = await server.ssrLoadModule('/api/lead.js');
          await handler(req, res);
        } catch (err) {
          console.error('[api/lead dev]', err);
          if (!res.headersSent) res.status(500).json({ erro: String(err.message || err) });
        }
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    plugins: [react(), apiDev(env)],
    resolve: {
      // permite imports como "@/components/ui/Icons"
      alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
    },
  };
});
