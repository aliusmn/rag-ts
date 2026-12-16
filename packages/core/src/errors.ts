export type RagErrorCode =
  /** No registered parser supports the input. */
  | 'NO_PARSER'
  /** `answer()` was called but no `model` was configured. */
  | 'NO_MODEL'
  /** The input is malformed (empty docId, wrong vector size, ...). */
  | 'INVALID_INPUT'
  /** An embedder or store returned something inconsistent. */
  | 'ADAPTER_ERROR'
  /** The stored vectors were made with another embedding model. Run `reindex()`. */
  | 'EMBEDDING_MISMATCH'
  /** The configured store does not implement an optional method this feature needs. */
  | 'UNSUPPORTED'
  /** The document is outside the caller's `scope`. */
  | 'FORBIDDEN'
  /** The document does not exist, or is outside the caller's `scope`. */
  | 'NOT_FOUND';

/** Errors the core raises on purpose. HTTP adapters map `INVALID_INPUT`/`NO_PARSER` to 4xx. */
export class RagError extends Error {
  readonly code: RagErrorCode;
  constructor(code: RagErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RagError';
    this.code = code;
  }
}

export function isRagError(err: unknown): err is RagError {
  return err instanceof RagError;
}
