import { openai } from '@ai-sdk/openai';
import { aiSdkEmbedder, createRag } from '@aliusmn/rag-core';
import { QdrantStore } from '@aliusmn/rag-store-qdrant';

export const rag = createRag({
  store: new QdrantStore({
    url: process.env.QDRANT_URL!,
    collection: 'example-docs',
    payloadIndexes: { tenantId: 'keyword' },
  }),
  embedder: aiSdkEmbedder(openai.embedding('text-embedding-3-small'), 1536),
  model: openai('gpt-4o-mini'),
});
