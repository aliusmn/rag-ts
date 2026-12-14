import { embed, embedMany, type EmbeddingModel } from 'ai';
import type { Embedder } from './types.js';

export interface AiSdkEmbedderOptions {
  /** Retries done by the AI SDK per call. The ingest pipeline also retries whole batches. Default 2. */
  maxRetries?: number;
  /** Provider-specific options forwarded to the AI SDK (e.g. `{ openai: { dimensions: 512 } }`). */
  providerOptions?: Parameters<typeof embedMany>[0]['providerOptions'];
}

/**
 * Wraps a Vercel AI SDK embedding model as an `Embedder`. The public `Embedder`
 * interface does not expose AI SDK types, so upgrading the SDK does not break it.
 *
 *   aiSdkEmbedder(openai.embedding('text-embedding-3-small'), 1536)
 */
export function aiSdkEmbedder(model: EmbeddingModel, dimension: number, opts: AiSdkEmbedderOptions = {}): Embedder {
  const maxRetries = opts.maxRetries ?? 2;
  const modelId = typeof model === 'string' ? model : model.modelId;

  const check = (v: number[]) => {
    if (v.length !== dimension) {
      throw new Error(
        `Embedding model "${modelId}" returned ${v.length} dimensions, but the embedder was configured with ${dimension}.`,
      );
    }
    return v;
  };

  return {
    dimension,
    modelId,
    async embedMany(texts) {
      if (texts.length === 0) return [];
      const { embeddings } = await embedMany({
        model,
        values: texts,
        maxRetries,
        ...(opts.providerOptions ? { providerOptions: opts.providerOptions } : {}),
      });
      return embeddings.map(check);
    },
    async embedQuery(text) {
      const { embedding } = await embed({
        model,
        value: text,
        maxRetries,
        ...(opts.providerOptions ? { providerOptions: opts.providerOptions } : {}),
      });
      return check(embedding);
    },
  };
}
