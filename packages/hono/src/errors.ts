import { isRagError } from '@aliusmn/rag-core';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { z } from 'zod';

/** Every error response has this shape. */
export interface ErrorBody {
  error: {
    code: string;
    message: string;
    issues?: { path: (string | number)[]; message: string }[];
  };
}

export function errorJson(
  c: Context,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  issues?: ErrorBody['error']['issues'],
) {
  const body: ErrorBody = { error: { code, message, ...(issues ? { issues } : {}) } };
  return c.json(body, status);
}

export function validationError(c: Context, error: z.ZodError) {
  return errorJson(
    c,
    400,
    'VALIDATION_ERROR',
    'Request body is invalid',
    error.issues.map((i) => ({ path: i.path.map((p) => (typeof p === 'symbol' ? String(p) : p)), message: i.message })),
  );
}

const RAG_STATUS: Record<string, ContentfulStatusCode> = {
  INVALID_INPUT: 400,
  NO_PARSER: 415,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  NO_MODEL: 501,
  UNSUPPORTED: 501,
};

/** `app.onError` handler: maps known errors to status codes and hides internals. */
export function handleError(err: Error, c: Context) {
  if (err instanceof HTTPException) {
    if (err.status === 413) return errorJson(c, 413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
    return errorJson(c, err.status, 'HTTP_ERROR', err.message || 'Request failed');
  }
  if (isRagError(err)) {
    const status = RAG_STATUS[err.code];
    if (status) return errorJson(c, status, err.code, err.message);
  }
  console.error('[hono-rag]', err);
  return errorJson(c, 500, 'INTERNAL_ERROR', 'Internal server error');
}
