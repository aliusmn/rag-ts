import {
  assertFilter,
  mergeFilters,
  type Access,
  type Acl,
  type Filter,
  type IngestDocument,
  type Rag,
  type SearchHit,
} from '@aliusmn/rag-core';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createMiddleware } from 'hono/factory';
import { streamSSE } from 'hono/streaming';
import type { z } from 'zod';
import { errorJson, handleError, validationError } from './errors.js';
import { aclSchema, askBodySchema, ingestBodySchema, searchBodySchema } from './schemas.js';

export type { ErrorBody } from './errors.js';
export { handleError } from './errors.js';
export * from './schemas.js';

/** Context variables set by `ragMiddleware`. */
export type RagVariables = { rag: Rag };

/** Puts the RAG instance on the context as `c.var.rag`, for your own routes. */
export function ragMiddleware(rag: Rag): MiddlewareHandler<{ Variables: RagVariables }> {
  return createMiddleware<{ Variables: RagVariables }>(async (c, next) => {
    c.set('rag', rag);
    await next();
  });
}

export type RagRouteName = 'ingest' | 'search' | 'ask' | 'delete' | 'access' | 'health';

export interface RagRoutesOptions {
  /** Turn routes off. All are on by default. */
  routes?: Partial<Record<RagRouteName, boolean>>;
  /** Any Hono middleware, e.g. `bearerAuth({ token })`. */
  auth?: MiddlewareHandler;
  /**
   * Routes that require `auth`. Default when `auth` is set: every route except `health`.
   */
  authFor?: RagRouteName[];
  /**
   * Filter every request is confined to, derived from the authenticated user, e.g.
   * `(c) => ({ must: { tenantId: c.get('user').tenantId } })`. Runs for search, ask, ingest and
   * delete, and is combined with the client's own filter, which can only narrow it.
   */
  resolveFilter?: (c: Context) => Filter | Promise<Filter>;
  /**
   * The person a search or question runs for, e.g.
   * `(c) => ({ userId: c.get('user').id, groups: c.get('user').groups })`. When set, only
   * documents whose ACL allows this person are used. Returning nothing means anonymous.
   */
  resolveAccess?: (c: Context) => Access | undefined | Promise<Access | undefined>;
  /** Max request body for ingest, in bytes. Default 20 MiB. */
  maxUploadBytes?: number;
  /** Max request body for search/ask, in bytes. Default 64 KiB. */
  maxQueryBytes?: number;
}

const DEFAULT_MAX_UPLOAD = 20 * 1024 * 1024;
const DEFAULT_MAX_QUERY = 64 * 1024;

/**
 * Sub-app with ready-made routes:
 *
 *   app.route('/rag', ragRoutes(rag, { auth: bearerAuth({ token }), authFor: ['ingest', 'delete'] }))
 *
 * POST /ingest · GET /ingest/:jobId · DELETE /documents/:docId · PUT /documents/:docId/access · POST /search · POST /ask (SSE) · GET /health
 */
export function ragRoutes(rag: Rag, opts: RagRoutesOptions = {}): Hono {
  const app = new Hono();
  app.onError(handleError);

  const enabled = (r: RagRouteName) => opts.routes?.[r] !== false;
  const authFor = new Set<RagRouteName>(opts.authFor ?? ['ingest', 'search', 'ask', 'delete', 'access']);
  const noop: MiddlewareHandler = async (_c, next) => {
    await next();
  };
  const guard = (r: RagRouteName): MiddlewareHandler => (opts.auth && authFor.has(r) ? opts.auth : noop);
  const tooLarge = (c: Context) => errorJson(c, 413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
  const uploadLimit = bodyLimit({ maxSize: opts.maxUploadBytes ?? DEFAULT_MAX_UPLOAD, onError: tooLarge });
  const queryLimit = bodyLimit({ maxSize: opts.maxQueryBytes ?? DEFAULT_MAX_QUERY, onError: tooLarge });

  const scopeOf = async (c: Context): Promise<{ scope?: Filter }> => {
    if (!opts.resolveFilter) return {};
    const scope = (await opts.resolveFilter(c)) as Filter | null | undefined;
    // No filter would mean no restriction, so a resolver that found no user must not slip through.
    if (!scope) throw new Error('resolveFilter returned nothing; return {} to allow everything');
    try {
      assertFilter(scope);
    } catch (cause) {
      // A server-side mistake, not bad input from the client.
      throw new Error('resolveFilter returned an invalid filter', { cause });
    }
    return { scope };
  };

  const accessOf = async (c: Context): Promise<Access | undefined> =>
    opts.resolveAccess ? ((await opts.resolveAccess(c)) ?? {}) : undefined;

  if (enabled('ingest')) {
    app.post('/ingest', guard('ingest'), uploadLimit, async (c) => {
      const body = await parseJson(c, ingestBodySchema);
      if (body instanceof Response) return body;
      const docs = 'documents' in body ? body.documents : [body];
      const documents = docs.map((d): IngestDocument => ({
        docId: d.docId,
        input: { kind: 'text' as const, text: d.text, ...(d.format ? { format: d.format } : {}) },
        ...(d.metadata ? { metadata: d.metadata } : {}),
        ...(d.acl ? { acl: toAcl(d.acl) } : {}),
        ...(d.force ? { force: true } : {}),
      }));
      const scope = await scopeOf(c);
      if (rag.canEnqueue) return c.json(await rag.enqueue(documents, scope), 202);
      const results = await rag.ingest(documents, scope);
      return c.json({ results });
    });
  }

  if (enabled('ingest') && rag.canEnqueue) {
    app.get('/ingest/:jobId', guard('ingest'), async (c) => {
      const job = await rag.getJob(c.req.param('jobId'), await scopeOf(c));
      if (!job) return errorJson(c, 404, 'NOT_FOUND', 'Job not found');
      const { scope: _scope, ...status } = job;
      return c.json({
        ...status,
        documents: status.documents.map((d) =>
          // Internal errors can hold connection strings and the like; keep them on the server.
          d.error?.code === 'INTERNAL_ERROR' ? { ...d, error: { ...d.error, message: 'Ingest failed' } } : d,
        ),
      });
    });
  }

  if (enabled('delete')) {
    app.delete('/documents/:docId', guard('delete'), async (c) => {
      const docId = c.req.param('docId');
      if (!docId) return errorJson(c, 400, 'VALIDATION_ERROR', 'docId is required');
      await rag.remove(docId, await scopeOf(c));
      return c.body(null, 204);
    });
  }

  if (enabled('access')) {
    app.put('/documents/:docId/access', guard('access'), queryLimit, async (c) => {
      const body = await parseJson(c, aclSchema);
      if (body instanceof Response) return body;
      await rag.updateAccess(c.req.param('docId'), toAcl(body), await scopeOf(c));
      return c.body(null, 204);
    });
  }

  if (enabled('search')) {
    app.post('/search', guard('search'), queryLimit, async (c) => {
      const body = await parseJson(c, searchBodySchema);
      if (body instanceof Response) return body;
      const hits = await rag.retrieve(body.query, retrieveOpts(body, await scopeOf(c), await accessOf(c)));
      return c.json({ hits: hits.map(serializeHit) });
    });
  }

  if (enabled('ask')) {
    app.post('/ask', guard('ask'), queryLimit, async (c) => {
      const body = await parseJson(c, askBodySchema);
      if (body instanceof Response) return body;
      const result = await rag.answer(body.question, {
        ...retrieveOpts(body, await scopeOf(c), await accessOf(c)),
        abortSignal: c.req.raw.signal,
      });
      const sources = result.sources.map(serializeHit);

      if (body.stream === false) {
        return c.json({ answer: await result.text, sources });
      }

      // SSE: `sources` first (so the UI can show them right away), then `delta`s, then `done`.
      return streamSSE(c, async (stream) => {
        await stream.writeSSE({ event: 'sources', data: JSON.stringify(sources) });
        try {
          let text = '';
          for await (const delta of result.textStream) {
            text += delta;
            await stream.writeSSE({ event: 'delta', data: JSON.stringify(delta) });
          }
          await stream.writeSSE({ event: 'done', data: JSON.stringify({ text }) });
        } catch (err) {
          console.error('[hono-rag] /ask stream failed', err);
          await stream.writeSSE({
            event: 'error',
            data: JSON.stringify({ code: 'STREAM_ERROR', message: 'Answer generation failed' }),
          });
        }
      });
    });
  }

  if (enabled('health')) {
    app.get('/health', guard('health'), async (c) => {
      const h = await rag.health();
      return c.json(h.ok ? { ok: true, store: h.store } : { ok: false, store: h.store }, h.ok ? 200 : 503);
    });
  }

  return app;
}

async function parseJson<S extends z.ZodType>(c: Context, schema: S): Promise<z.infer<S> | Response> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return errorJson(c, 400, 'INVALID_JSON', 'Request body must be valid JSON');
  }
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : validationError(c, parsed.error);
}

function retrieveOpts(
  body: { topK?: number | undefined; minScore?: number | undefined; filter?: Filter | undefined },
  { scope }: { scope?: Filter },
  access: Access | undefined,
) {
  const filter = mergeFilters(scope, body.filter);
  return {
    ...(body.topK !== undefined ? { topK: body.topK } : {}),
    ...(body.minScore !== undefined ? { minScore: body.minScore } : {}),
    ...(filter ? { filter } : {}),
    ...(access ? { access } : {}),
  };
}

function toAcl(acl: z.infer<typeof aclSchema>): Acl {
  if (acl === 'public') return acl;
  return { ...(acl.users ? { users: acl.users } : {}), ...(acl.groups ? { groups: acl.groups } : {}) };
}

function serializeHit(h: SearchHit) {
  // Readers should not learn who else has access.
  const { acl: _acl, ...metadata } = h.metadata;
  return { id: h.id, docId: h.docId, text: h.text, score: h.score, metadata };
}
