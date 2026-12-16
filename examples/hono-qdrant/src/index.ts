// A multi-tenant API: every user sees only their company's documents, and within those only
// the ones their user or group may read.
import { serve } from '@hono/node-server';
import { ragRoutes } from '@aliusmn/hono-rag';
import { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import { rag } from './rag.js';

interface User {
  id: string;
  tenantId: string;
  groups: string[];
}

// Demo only: replace with your real login (sessions, JWT, ...).
const USERS: Record<string, User> = {
  'token-ann': { id: 'ann', tenantId: 'acme', groups: ['hr'] },
  'token-bob': { id: 'bob', tenantId: 'acme', groups: [] },
  'token-eve': { id: 'eve', tenantId: 'globex', groups: ['hr'] },
};

const requireUser = createMiddleware<{ Variables: { user: User } }>(async (c, next) => {
  const token = c.req.header('authorization')?.replace(/^Bearer /, '') ?? '';
  const user = Object.hasOwn(USERS, token) ? USERS[token] : undefined;
  if (!user) return c.json({ error: { code: 'UNAUTHORIZED', message: 'Unknown token' } }, 401);
  c.set('user', user);
  await next();
});

const requireHr = createMiddleware<{ Variables: { user: User } }>(async (c, next) => {
  if (!c.get('user').groups.includes('hr')) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Only HR may change documents' } }, 403);
  }
  await next();
});

const app = new Hono<{ Variables: { user: User } }>();
app.use('/rag/*', requireUser);
app.route(
  '/rag',
  ragRoutes(rag, {
    auth: requireHr,
    authFor: ['ingest', 'delete', 'access'],
    resolveFilter: (c) => ({ must: { tenantId: (c.get('user') as User).tenantId } }),
    resolveAccess: (c) => {
      const user = c.get('user') as User;
      return { userId: user.id, groups: user.groups };
    },
  }),
);

await rag.init();
serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000) }, ({ port }) => {
  console.warn(`Listening on http://localhost:${port}`);
});
