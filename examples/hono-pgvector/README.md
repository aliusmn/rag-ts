# Hono + PostgreSQL: background ingest

Anyone can search and ask; only an administrator can add documents. `POST /ingest` answers at once with a job id, and the work happens in the background.

From the repository root:

```bash
pnpm install && pnpm build
docker compose up -d postgres
cp examples/hono-pgvector/.env.example examples/hono-pgvector/.env   # then fill in OPENAI_API_KEY
pnpm --filter example-hono-pgvector dev
```

Add a document, then use the returned `jobId` to follow it:

```bash
curl -X POST localhost:3000/rag/ingest -H 'authorization: Bearer change-me' -H 'content-type: application/json' \
  -d '{"docId":"leave","text":"# Leave\nEmployees get 12 days of annual leave.","format":"markdown"}'

curl localhost:3000/rag/ingest/JOB_ID -H 'authorization: Bearer change-me'
```

Ask a question; the answer is streamed:

```bash
curl -N -X POST localhost:3000/rag/ask -H 'content-type: application/json' \
  -d '{"question":"How many days of annual leave do I get?"}'
```
