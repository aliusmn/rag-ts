# Hono + Qdrant: tenants and document permissions

Each user belongs to a company (tenant) and to groups. Users find only documents of their own company that their user or group may read. The three demo users are in `src/index.ts`.

From the repository root:

```bash
pnpm install && pnpm build
docker compose up -d qdrant
cp examples/hono-qdrant/.env.example examples/hono-qdrant/.env   # then fill in OPENAI_API_KEY
pnpm --filter example-hono-qdrant dev
```

Ann (HR at Acme) adds a document only HR may read:

```bash
curl -X POST localhost:3000/rag/ingest -H 'authorization: Bearer token-ann' -H 'content-type: application/json' \
  -d '{"docId":"salaries","text":"Salary band A is 10 to 12 million.","acl":{"groups":["hr"]}}'
```

Ann finds it. Bob (Acme, not in HR) and Eve (HR at another company) do not:

```bash
for t in ann bob eve; do
  curl -s -X POST localhost:3000/rag/search -H "authorization: Bearer token-$t" \
    -H 'content-type: application/json' -d '{"query":"salary band"}'; echo
done
```

Ann gives Bob access, without embedding the document again:

```bash
curl -X PUT localhost:3000/rag/documents/salaries/access -H 'authorization: Bearer token-ann' \
  -H 'content-type: application/json' -d '{"users":["bob"],"groups":["hr"]}'
```
