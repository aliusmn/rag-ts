// Public search and questions, admin-only writes, and ingest in the background.
import { serve } from '@hono/node-server';
import { ragRoutes } from '@aliusmn/hono-rag';
import { Hono } from 'hono';
import { bearerAuth } from 'hono/bearer-auth';
import { rag } from './rag.js';

const token = process.env.RAG_ADMIN_TOKEN;
if (!token) throw new Error('Set RAG_ADMIN_TOKEN');

const app = new Hono();
app.route('/rag', ragRoutes(rag, { auth: bearerAuth({ token }), authFor: ['ingest', 'delete', 'access'] }));

await rag.init();
serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000) }, ({ port }) => {
  console.warn(`Listening on http://localhost:${port}`);
});
