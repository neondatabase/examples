# Semantic memory with lakebase_vector

A semantic memory store that runs as a [Neon Function](https://neon.com/docs/compute/functions/overview) next to your database. It splits text into chunks, embeds each chunk with Neon AI Gateway, stores the vectors with [`lakebase_vector`](https://neon.com/docs/extensions/lakebase-vector), and recalls the closest chunks with a `lakebase_ann` index, native similarity cutoffs, and selective namespace prefiltering.

- [`qwen3-embedding-0-6b`](https://neon.com/docs/ai-gateway/models/qwen3-embedding-0-6b) turns text into 1024-dimensional embeddings.
- [`lakebase_vector`](https://neon.com/docs/extensions/lakebase-vector) indexes them in a `vector_memory_chunks` table using `lakebase_ann` (IVF partitioning with RaBitQ quantization) — the same `vector` types and `<=>` cosine syntax as `pgvector`, with 4–8x compression, 50–100x faster index builds than HNSW, sequential I/O for fast cold starts, and scale past 1 billion vectors on a single index.
- **`minScore` sphere cutoffs** push cosine similarity thresholds into the index with `<<=>> sphere(...)` so weak matches never leave Postgres.
- **`namespace` prefiltering** scopes recall per user, agent, or team using `SET LOCAL lakebase_ann.prefilter = on`.

For hybrid search that adds BM25 keyword search over the same chunks, see the [`lakebase-search-memory`](https://neon.com/functions/templates/lakebase-search-memory) template.

## Scaffold it

`lakebase_vector` requires Postgres 16 or later. Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new lakebase-vector-memory --slug vectormemory
```

The CLI writes `functions/vectormemory/index.ts` and declares `vectormemory` and `aiGateway: true` in `neon.ts` (on Neon CLI 9.14.0 or later).

On an older CLI, enable AI Gateway on the linked branch:

```bash
neon config add ai-gateway
```

AI Gateway requires prepaid credits and a project in a supported region. See the [AI Gateway quickstart](https://neon.com/docs/ai-gateway/get-started) and [prepaid credits](https://neon.com/docs/ai-gateway/prepaid-credits).

Deploy once so Neon provisions the gateway and pulls `DATABASE_URL`, `NEON_AI_GATEWAY_BASE_URL`, and `NEON_AI_GATEWAY_TOKEN` into `.env.local`:

```bash
neon deploy --env .env.local
```

## Run locally

```bash
neon dev
```

`neon dev` loads `.env.local` and prints the URL to call. The examples below use `$URL` for that URL.

The first request creates the `lakebase_vector` extension (and `pgvector` through `CASCADE`), the `vector_memory_chunks` table, and its `lakebase_ann` index.

### Inspect the index

```bash
curl -s "$URL/"
```

```json
{
  "name": "Semantic memory with lakebase_vector",
  "model": "qwen3-embedding-0-6b",
  "dimensions": 1024,
  "index": {
    "name": "vector_memory_chunks_embedding_idx",
    "method": "lakebase_ann",
    "version": "_2",
    "lists": [],
    "defaultProbes": [],
    "defaultEpsilon": 1.9
  },
  "routes": [
    "POST /memory { id?, namespace?, content }",
    "POST /recall { query, limit?, namespace?, minScore? }",
    "DELETE /memory?id=...&namespace=..."
  ]
}
```

`index` comes straight from `lakebase_ann_index_info(...)`. An empty `lists` array means the index is currently in exact flat-search mode; see [Rebuild the vector index as the store grows](#notes).

### Remember

Store a memory under an id you choose:

```bash
curl -s -X POST "$URL/memory" \
  -H 'content-type: application/json' \
  -d '{
    "id": "user-42",
    "content": "Ada prefers aisle seats and decaf coffee.\n\nHer onboarding call is on Thursdays at 10:00."
  }'
```

```json
{
  "id": "user-42",
  "namespace": "default",
  "chunks": 1,
  "model": "qwen3-embedding-0-6b"
}
```

`id` and `namespace` are optional. Without `id`, the function generates a UUID; without `namespace`, it uses `"default"`:

```bash
curl -s -X POST "$URL/memory" \
  -H 'content-type: application/json' \
  -d '{"content":"The deploy freeze starts on December 20 and lifts on January 5."}'
```

```json
{
  "id": "0b8f0f4e-6a1f-4c2f-9c0e-2d5a1f7b3c91",
  "namespace": "default",
  "chunks": 1,
  "model": "qwen3-embedding-0-6b"
}
```

Save the id if you want to replace or forget the memory later. Add two memories in separate namespaces to test scoped recall and similarity cutoffs:

```bash
curl -s -X POST "$URL/memory" -H 'content-type: application/json' \
  -d '{"id":"incident-reviews","namespace":"team-platform","content":"The platform team runs incident reviews on the first Tuesday of each month."}'

curl -s -X POST "$URL/memory" -H 'content-type: application/json' \
  -d '{"id":"wifi","namespace":"office-berlin","content":"The Berlin office Wi-Fi password rotates every Monday morning."}'
```

Sending an existing `(namespace, id)` replaces that memory; the response's `chunks` field counts what it holds now:

```bash
curl -s -X POST "$URL/memory" \
  -H 'content-type: application/json' \
  -d '{
    "id": "user-42",
    "content": "Ada prefers aisle seats. She switched from decaf to oat flat whites.\n\nHer onboarding call moved to Fridays at 10:00."
  }'
```

### Recall

Search for the chunks closest to a query:

```bash
curl -s -X POST "$URL/recall" \
  -H 'content-type: application/json' \
  -d '{"query":"When does Ada have her onboarding call?","limit":3}'
```

```json
{
  "query": "When does Ada have her onboarding call?",
  "model": "qwen3-embedding-0-6b",
  "matches": [
    {
      "id": "user-42",
      "namespace": "default",
      "chunk": 0,
      "content": "Ada prefers aisle seats. She switched from decaf to oat flat whites.\n\nHer onboarding call moved to Fridays at 10:00.",
      "score": 0.7144
    },
    {
      "id": "incident-reviews",
      "namespace": "team-platform",
      "chunk": 0,
      "content": "The platform team runs incident reviews on the first Tuesday of each month.",
      "score": 0.3876
    },
    {
      "id": "0b8f0f4e-6a1f-4c2f-9c0e-2d5a1f7b3c91",
      "namespace": "default",
      "chunk": 0,
      "content": "The deploy freeze starts on December 20 and lifts on January 5.",
      "score": 0.3873
    }
  ]
}
```

`score` is cosine similarity, so higher is closer. Without `minScore`, nearest-neighbor search always returns the closest rows, so the second and third results above are noise.

Pass `minScore` to push a similarity cutoff into the `lakebase_ann` index using `<<=>> sphere(...)` and drop weak matches in Postgres:

```bash
curl -s -X POST "$URL/recall" \
  -H 'content-type: application/json' \
  -d '{"query":"When does Ada have her onboarding call?","limit":3,"minScore":0.5}'
```

```json
{
  "query": "When does Ada have her onboarding call?",
  "model": "qwen3-embedding-0-6b",
  "matches": [
    {
      "id": "user-42",
      "namespace": "default",
      "chunk": 0,
      "content": "Ada prefers aisle seats. She switched from decaf to oat flat whites.\n\nHer onboarding call moved to Fridays at 10:00.",
      "score": 0.7144
    }
  ]
}
```

Calibrate `minScore` on your own data — scores depend on the model and the content.

Pass `namespace` to scope recall to one user, agent, or team. The function enables `SET LOCAL lakebase_ann.prefilter = on` inside a transaction so `lakebase_ann` applies the selective filter before reranking:

```bash
curl -s -X POST "$URL/recall" \
  -H 'content-type: application/json' \
  -d '{"query":"How do I get on the guest network in Berlin?","namespace":"office-berlin","minScore":0.4}'
```

```json
{
  "query": "How do I get on the guest network in Berlin?",
  "model": "qwen3-embedding-0-6b",
  "matches": [
    {
      "id": "wifi",
      "namespace": "office-berlin",
      "chunk": 0,
      "content": "The Berlin office Wi-Fi password rotates every Monday morning.",
      "score": 0.6348
    }
  ]
}
```

`limit` defaults to 5 and accepts 1–20.

### Forget

```bash
curl -s -X DELETE "$URL/memory?id=user-42"
```

```json
{ "id": "user-42", "namespace": "default", "chunksDeleted": 1 }
```

For a memory stored in a non-default namespace, pass `&namespace=...`:

```bash
curl -s -X DELETE "$URL/memory?id=wifi&namespace=office-berlin"
```

`chunksDeleted` counts every chunk of that memory.

## Routes

<Operations>

| Method | Route | Body | Result |
| --- | --- | --- | --- |
| `GET` | `/` | None | The model, dimensions, `lakebase_ann` index info, and route list |
| `POST` | `/memory` | `{ "id"?: string, "namespace"?: string, "content": string }` | The memory id, namespace, and number of chunks stored |
| `POST` | `/recall` | `{ "query": string, "limit"?: number, "namespace"?: string, "minScore"?: number }` | Closest chunks, best first |
| `DELETE` | `/memory?id=...&namespace=...` | None | The memory id, namespace, and number of chunks deleted |

</Operations>

`content` is limited to 20,000 characters, `query` to 2,000, and `id` / `namespace` to 200. `minScore` accepts a number from `0` to less than `1`.

## Errors

| Status | Meaning |
| --- | --- |
| `400` | The body is not JSON or exceeds 128 KB, a field fails validation, or `DELETE /memory` has no valid `id` (or an invalid `namespace`). |
| `404` | The memory to delete does not exist, or the path does not match a route. |
| `405` | The method is not allowed for that path. |
| `502` | AI Gateway rejected the embedding request, including on a rate limit or the daily spend cap, or returned a malformed vector. |
| `503` | `NEON_AI_GATEWAY_BASE_URL` or `NEON_AI_GATEWAY_TOKEN` is unset, or a database query failed. |

## Public URL

After the first deploy from [Scaffold it](#scaffold-it), `neon functions get` prints the function's public URL, where the same routes work:

```bash
neon functions get vectormemory
```

## How it works

`POST /memory` splits the text into chunks of at most 1,000 characters, preferring blank-line boundaries and then word boundaries. It sends every chunk to AI Gateway in one embeddings request, then upserts each row by `(namespace, memory_id, chunk_index)` in a single transaction:

```sql
INSERT INTO vector_memory_chunks (namespace, memory_id, chunk_index, content, embedding)
VALUES ($1, $2, $3, $4, $5::vector)
ON CONFLICT (namespace, memory_id, chunk_index) DO UPDATE SET
  content = EXCLUDED.content,
  embedding = EXCLUDED.embedding,
  created_at = now();
```

Chunks left over from a longer previous version of the same memory are deleted in the same transaction.

`POST /recall` embeds the query with Qwen's retrieval instruction (`Instruct: Given a search query, retrieve relevant passages that answer the query\nQuery: `) and runs a cosine distance search backed by the `lakebase_ann` index:

```sql
BEGIN;
SET LOCAL lakebase_ann.prefilter = on;

SELECT namespace, memory_id, chunk_index, content,
       1 - (embedding <=> $1::vector) AS score
FROM vector_memory_chunks
WHERE namespace = $2
  AND embedding <<=>> sphere($1::vector, $3::real)
ORDER BY embedding <=> $1::vector
LIMIT $4;
COMMIT;
```

- `embedding <<=>> sphere($1::vector, $3::real)` is `lakebase_vector`'s cosine range operator (`distance < radius`, where `radius = 1 - minScore`). It pushes the similarity threshold directly into the `lakebase_ann` index scan.
- `SET LOCAL lakebase_ann.prefilter = on` runs inside a transaction (required with connection poolers) when `namespace` is set, evaluating the selective filter before full-precision reranking when Postgres scans the `lakebase_ann` index. Prefiltering is best for selective per-user or per-tenant namespaces; leave it off for filters that match most rows in the table.

## Notes

- **No authentication.** Function URLs are public, so anyone with the URL can read every stored memory through `/recall`, write or replace memories, and spend AI Gateway credits. `id` and `namespace` are grouping labels, not access control. Check a bearer token or add [Managed Better Auth](https://neon.com/docs/auth/overview) and derive `namespace` from the verified user before you expose the function.
- **Rebuild the vector index as the store grows.** The function creates the `lakebase_ann` index on an empty table, so it starts as an exact (flat) index and stays that way as rows arrive. That's accurate, and fast while the store is small. Once it holds many chunks, rebuild the index without blocking reads or writes so `lakebase_ann` partitions it, then check `GET /` or run `lakebase_ann_index_info`:

  ```sql
  REINDEX INDEX CONCURRENTLY vector_memory_chunks_embedding_idx;
  SELECT lakebase_ann_index_info('vector_memory_chunks_embedding_idx');
  ```

  `lists` is `[]` while flat and shows the IVF partition counts once partitioned. For higher recall on corpora up to 50 million chunks, build a replacement index with `build_mode = 'quality'` and keep the `vector_memory_chunks_embedding_idx` name (`GET /` looks it up by name):

  ```sql
  CREATE INDEX CONCURRENTLY vector_memory_chunks_embedding_idx_q
    ON vector_memory_chunks USING lakebase_ann (embedding vector_cosine_ops)
    WITH (build_mode = 'quality');
  DROP INDEX CONCURRENTLY vector_memory_chunks_embedding_idx;
  ALTER INDEX vector_memory_chunks_embedding_idx_q RENAME TO vector_memory_chunks_embedding_idx;
  ```
- **Measure recall and tune search in SQL.** Once the index is partitioned, `lakebase_ann_advise` (requires `lakebase_vector` 1.1.2+; upgrade with `ALTER EXTENSION lakebase_vector UPDATE`) estimates recall@10 and measures p50/p95 latency across candidate `probes` values using sampled vectors from your table:

  ```sql
  SELECT * FROM lakebase_ann_advise(
    'vector_memory_chunks_embedding_idx',
    (SELECT array_agg(embedding) FROM lakebase_ann_sample(NULL::vector_memory_chunks, 128))
  );
  ```

  `lakebase_ann.probes` (once partitioned) and `lakebase_ann.epsilon` (both `'auto'` by default) trade recall for latency; set them with `SET LOCAL` inside a transaction on pooled connections. See [Index tuning](https://neon.com/docs/extensions/lakebase-vector#index-tuning).
- **Prewarm after scale-to-zero.** For low tail latency on the first query after a compute wakes up, preload the index routing structures with `SELECT lakebase_ann_prewarm('vector_memory_chunks_embedding_idx', 'routing');` (or `'search'` for the full hot portion).
- **Higher compression at scale.** `lakebase_ann` also indexes pgvector's `halfvec` and `lakebase_vector`'s `rabitq8` and `rabitq4` quantized types (`halfvec_cosine_ops`, `rabitq8_cosine_ops`, `rabitq4_cosine_ops`). Switching requires changing the `embedding` column type and query cast.
- **Model and dimensions.** `EMBEDDING_MODEL` and `EMBEDDING_DIMENSIONS` are constants at the top of `functions/vectormemory/index.ts`. The three embedding models on AI Gateway all return 1024 dimensions, and `qwen3-embedding-0-6b` can return shorter vectors through the `dimensions` parameter. A different width needs a different column type and index: change both constants, alter or recreate the `embedding` column, rebuild the index, and re-embed every row. The function rejects any embedding whose length isn't `EMBEDDING_DIMENSIONS`.
- **Query instruction.** Only queries carry the Qwen task instruction, taken from the model's own `query` prompt; stored chunks are embedded with the empty `document` prompt. That asymmetry is what the model expects, and prefixing documents would mean re-embedding every row. Changing `QUERY_INSTRUCTION` only affects new queries, so existing rows stay valid; switching models still means re-embedding everything.
- **Tune chunking.** Change `CHUNK_CHARS` to trade context size for recall precision. The template doesn't overlap chunks, so a fact split across a boundary can be harder to retrieve.
- **Use migrations in production.** Creating the schema on first use is a quick-start shortcut. Use a migration tool such as [Drizzle](https://neon.com/docs/guides/drizzle) or [Prisma](https://neon.com/docs/guides/prisma) for ongoing changes. Create the `lakebase_vector` extension before the table and index.
