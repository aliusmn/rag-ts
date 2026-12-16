import { z } from 'zod';

const scalar = z.union([z.string(), z.number(), z.boolean()]);

export const metadataSchema = z.record(
  z.string().min(1),
  z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
);

export const filterSchema = z
  .object({
    must: z.record(z.string().min(1), z.union([scalar, z.array(z.union([z.string(), z.number()]))])).optional(),
    mustNot: z.record(z.string().min(1), z.union([scalar, z.array(scalar)])).optional(),
  })
  .strict();

export const ingestDocumentSchema = z
  .object({
    docId: z.string().min(1).max(512),
    text: z.string(),
    format: z.enum(['text', 'markdown', 'html']).optional(),
    metadata: metadataSchema.optional(),
    force: z.boolean().optional(),
  })
  .strict();

export const MAX_DOCUMENTS_PER_REQUEST = 100;

/** Either one document, or `{ documents: [...] }`. */
export const ingestBodySchema = z.union([
  z.object({ documents: z.array(ingestDocumentSchema).min(1).max(MAX_DOCUMENTS_PER_REQUEST) }).strict(),
  ingestDocumentSchema,
]);

const retrieveFields = {
  topK: z.number().int().min(1).max(50).optional(),
  minScore: z.number().min(-1).max(1).optional(),
  filter: filterSchema.optional(),
};

export const searchBodySchema = z.object({ query: z.string().trim().min(1).max(4000), ...retrieveFields }).strict();

export const askBodySchema = z
  .object({
    question: z.string().trim().min(1).max(4000),
    /** `false` returns one JSON response instead of an SSE stream. Default true. */
    stream: z.boolean().optional(),
    ...retrieveFields,
  })
  .strict();

export type IngestBody = z.infer<typeof ingestBodySchema>;
export type SearchBody = z.infer<typeof searchBodySchema>;
export type AskBody = z.infer<typeof askBodySchema>;
