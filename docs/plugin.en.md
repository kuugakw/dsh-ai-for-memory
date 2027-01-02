# AI for Memory — layered project memory for DeepSeek Harness

> Current release: see [CHANGELOG](../CHANGELOG.md). AI for Memory is a project-level memory plugin for **DeepSeek Harness (DSH)**: six accuracy layers plus one user-profile layer for the AI, eleven `aim_*` tools, a Web panel, per-conversation isolation, restorable context cleanup, BM25/SQL/RAG retrieval, conflict-checked knowledge (with edit-then-confirm), and risk-reviewed decisions — packaged as an installable DSH bundle.
>
> This page is the English entry point. The in-depth documentation under [`docs/`](.) is written in Chinese and is authoritative when the two disagree. Entry points are also available in Japanese at [`plugin.ja.md`](plugin.ja.md) and Korean at [`plugin.ko.md`](plugin.ko.md).

---

## 1. Design in one screen

- **JSON is the source of truth.** Every record is a readable JSON file. SQLite, the RAG index and exports are derived views: damaging a derived view cannot damage the JSON source, and every view can be rebuilt.
- **Local first.** With no models configured, the plugin performs lexical retrieval, context cleanup, knowledge extraction (rules) and decision review entirely offline. No network call is made unless you explicitly configure an endpoint and enable the feature that uses it.
- **Zero runtime dependencies.** The plugin uses only Node.js built-ins (`node:sqlite`, `zlib`, `crypto`, …). There is no `better-sqlite3`, no ONNX runtime, no embedded vector database.
- **Model output is not a fact.** Knowledge written by a model starts as `provenance: model` / `verified: false`, is down-ranked in retrieval, and only becomes a confirmed fact after the user confirms it.
- **Memory is data, not instructions.** Everything injected into the model context from memory (search results, SQL rows, restored archives) is wrapped in explicit `<<<MEMORY-DATA … >>>` boundaries and labelled as reference data that must not be executed.
- **Conversations are private by default.** Cross-conversation retrieval only sees conversations the user has explicitly opened; `scope=all` includes the shared layer by default and `include_shared=false` or `scope=session` excludes it.

## 2. Requirements and installation

| Item | Requirement |
| --- | --- |
| Node.js | **22.15 or newer** (`node:sqlite`, `zlib` zstd) |
| DSH | **0.2.0-rc.1 or newer** (bundle compatibility) |
| Runtime dependencies | none |

Install from the plugin market or by package name:

```bash
dsh plugin --profile <profile> add dsh-ai-for-memory
```

Load a local checkout instead:

```text
plugin_manager action=install_bundle target=<path to dsh-ai-for-memory>
```

Default storage lives in `$DSH_HOME/ai-for-memory/` (usually `~/.dsh/ai-for-memory/`). The root can be overridden with the `root` config key. Files are created mode `0600`, directories `0700`; a one-time `chmod` scan upgrades files written by older versions.

### Tool registration modes

`toolsMode` defaults to `core`, which registers four everyday tools: `aim_memory`, `aim_search`, `aim_context`, `aim_user`. `aim_related`, `aim_skill`, `aim_decide`, `aim_memory_admin`, `aim_ask`, `aim_api`, and `aim_repair` require `toolsMode: 'full'` or an explicit `enabledTools` entry. Routine tool activity is recorded automatically, so `aim_decide` is only an optional written review. `aim_search related=true` returns the associative section directly, and `aim_skill` is an optional local skill library (use DSH's own skill entry point for DSH skills). The panel settings page gives every tool two switches: **Model** controls only schema exposure (`enabledTools`, with `null` = use `toolsMode`, an array = register exactly those, `[]` = hide all from the model; the feature keeps running via panel/MCP/automatic flows), while **Overall** stops the whole feature (`disabledFeatures`: no model schema, panel/MCP/external calls refused, and its automatic work — injection, cleanup, prefetch, decision logging, knowledge promotion, snapshots — is disabled; existing data is retained). `aim_user` belongs to core (only its automatic injection is opt-in). `aim_skill` indexes `SKILL.md` names/descriptions and reads a body only when asked, so no skill text is injected automatically. The MCP endpoint is independent of this switch (see §12).

## 3. The seven layers

| Layer | What it is | Why it exists |
| --- | --- | --- |
| `staging` | One-line process records of what just happened | Capture decisions, errors and UI facts without compressing them first |
| `archive` | The same records, classified in one pass | Make the process log reusable; `stage` writes both, so archive is a view, not a second step |
| `snapshots` | Exact state objects | Restore a known-good state later |
| `knowledge` | One conclusion per record | Reviewable, searchable, exportable project facts |
| `decisions` | Thesis / antithesis / risk review | Record why a high-risk choice was made |
| `contexts` | Full conversation archives | Clear old turns without losing the text |
| `user` | User profile, shared + per-conversation | Seventh layer, aimed at the AI: preferences, style, habits, boundaries; shared rows apply everywhere, conversation rows only in that chat, and entries may target selected conversations via `viewers`; never part of the six accuracy layers |

The first six layers are accuracy layers: they answer what the project facts are, why a decision was made, and where cleared context went. The seventh, `user`, is AI-facing: it shapes how the model answers and is deliberately not part of the accuracy statistics.

Trigger delivery rate is **not a layer and not a success metric**: `metrics/hit-rate.json` records attempts/injections per trigger kind, signature and document, parks zero-yield signatures and downranks cold documents. Injection is exposure, not proof that the model used the note; forced probe outcomes go to `metrics/counterfactual.jsonl`, where the Diagnostics page reports a mis-suppression rate; cold recovery is observational, not causal. It only accelerates and improves precision; it is shown on the Diagnostics page and never counted as memory content.

Knowledge is the top of the funnel: process records and archives can be promoted into reviewable knowledge cards, and conversations can be archived before their turns are cleared from the window. Snapshots and context archives are independent stores and are listed together through `aim_memory_admin action=restorepoints`.

## 4. Conversation isolation

Each DSH conversation gets its own directory tree:

```text
sessions/s_<hash>/
├── session.json
├── staging/       archive/       snapshots/
├── knowledge/     decisions/     contexts/     rag/
```

The directory name is a stable hash of the Session id, never the raw id. There are three scopes:

- **`session`** (default for writes): only this conversation;
- **`shared`**: a common layer under the memory root, readable by every conversation;
- **`all`**: this conversation + conversations that explicitly opened themselves + the shared layer. The shared layer is included by default; pass `include_shared=false` or `scope=session` to exclude it. Hidden conversations are reported as a count, without leaking their names or contents.

`all` is not "every directory on disk". A conversation is readable by others only after the user grants access, per conversation:

| Setting | Who can read it | Stored as |
| --- | --- | --- |
| Closed (default) | Only itself | `public: false`, no `viewers` |
| Specific conversations | The selected conversations (multi-select) | `viewers: ["session-…"]` |
| All conversations | Every conversation | `public: true` |

Authorization is asymmetric (A opening itself to B does not require B to open itself to A), and closing a conversation clears its `viewers` list so a stale grant cannot survive. Usage weights are isolated too: each conversation has its own `knowledge/_usage.json`, hits decay with a 14-day half-life, and using another conversation's document never writes that document into the caller's usage file.

## 5. Retrieval

### 5.1 The local (zero-model) stack

`mode=bm25` is the default for `aim_search`. The local stack fuses three channels (plus an optional SQLite FTS5 channel via `mode=fts5` when `knowledgeBackend=sqlite`; the Diagnostics page probes `node:sqlite` and FTS5 separately and reports the failure reason):

1. **Lexical BM25** over the document text plus classification, tags and source. Metadata terms that do not appear in the body are added to the index once (they are not double-counted), so a tag or a source can retrieve a document whose text never mentions it. Documents longer than 600 characters are chunked at 360 characters with 80 characters of overlap, preferring paragraph and sentence boundaries; the returned hit is still the parent document, annotated with `chunked`, `chunk_index`, `chunk_start` and `chunk_chars`.
2. **Hash vector** — a deterministic 128-dimensional FNV-1a token vector. It is a cheap semantic-ish channel, not a substitute for a real embedding model; documents that share no token with the query score zero and never enter `vector`/`hybrid` results through collisions alone.
3. **Recency** — only an explicit follow-up (`刚才/刚刚/前面/上次说/之前说` …) activates this channel; a normal query is ranked by relevance alone. Follow-ups rank documents active within 72 hours by the later of `updated_at` and the conversation's `_usage.json` **first-read** timestamp (later reads never refresh it), fused as a third channel (`recencyWeight`, default **0.35**). First use rather than last use is what keeps a document from promoting itself every time it is retrieved. Follow-ups additionally fill `recencyGapFill` (default 2) recent documents even when they share no word with the query; those hits carry `recency_only=true`.

The three channels are fused with reciprocal rank fusion (RRF): local channels use `k=10`, and cross-conversation merging uses the same `k=10`. `k=60` (the original RRF paper value) was citation-only here — at 60, any two-channel row within rank 26 of both channels beats a single-channel rank 1, which is exactly the "mediocre both, buried semantic top" failure this store measured; `k=10` tightens that to rank 5. Only a channel that actually ranked a document contributes its weight — a document that a channel never ranked is not treated as rank 1. Confidence and "unverified model claim" penalties are re-applied after fusion, so ranking cannot swallow those signals. When several stores are searched, each store is ranked on its own scale and merged by rank rather than by raw BM25, because IDF grows with corpus size and a large store would otherwise systematically outrank a small one.

Each hit reports which channel it came from (`bm25_rank` / `vector_rank` / `recency_rank`, `recency_at`, `RRF=…`), the origin conversation, the usage weight, the confirmation state and the summary/full-text mode.

### 5.2 The SQL channel

For counts, aggregations, "latest N", tags, confidence, unconfirmed model claims and exact ids, the JSON documents are loaded into a temporary read-only SQLite database and the question is translated into a single `SELECT`/`WITH`:

- no writes; `load_extension`, `readfile`, `writefile`, `fts3_tokenizer` and similar extension/file functions are rejected;
- only the `knowledge_docs` table plus `json_each()` / `json_tree()` are allowed; internal tables, `JOIN`s other than those JSON table functions, and self-joins are rejected at parse time;
- every `SELECT` is wrapped as `WITH q AS (…) SELECT * FROM q LIMIT 50`, so a trailing `) --` cannot lift the cap; at most 50 rows, 2 MiB per value and 16 MiB per result are returned;
- the temporary database is cached per document set, and the cache key covers every view column (`tags`, `evidence`, `changes`, `created_at`, …), so editing only tags or migrating data rebuilds the view instead of answering from a stale one;
- across conversations, the same `doc_id` keeps one row per origin: `COUNT(*)` is the number of copies, `COUNT(DISTINCT doc_id)` the number of distinct facts.

### 5.3 Retrieval modes and the RAG index

"Retrieval mode" is a plugin-wide setting used by every place that needs search or similarity; RAG is the knowledge-base implementation of it, not a separate master switch.

| Mode | Needs | Behaviour |
| --- | --- | --- |
| `local` | nothing | BM25 + hash vector + recency; no index, no model calls |
| `embedding` | Embedding endpoint | Semantic recall + local BM25 fused with RRF; Rerank not required |
| `hybrid` | Embedding + Rerank | Semantic recall, then rerank; highest precision |
| `auto` (default) | whatever is running | Both local engines running → dual-model; only Embedding → single-model; neither → `local` |

The mode can be overridden per feature: **knowledge-base search** (`aim_search` / SQL / panel search) uses the RAG index when the mode is not local, while **topical context cleanup** uses the embedding endpoint directly for similarity and does not build an index or need Rerank.

When RAG is active:

- only the newest `maxDocs=1000` knowledge documents are indexed (`ragMaxDocs`, 50–10000); the manifest records `considered`, `truncated` and `deduped` (cosine ≥ 0.95 within a category) separately;
- long documents are embedded chunk by chunk; each chunk and short document carries a deterministic context header (category / tags / source), and the index stores only that small header plus the text reference instead of a second full copy of the body;
- the index is cached by manifest content hash, not file mtime; rebuilding uses an async cross-process write lock that never blocks the Node event loop;
- with a loopback Embedding endpoint (local llama.cpp / Ollama / LM Studio), knowledge writes — including those written by automatic tidying — trigger a debounced incremental rebuild after 7 seconds; cloud endpoints never auto-upload new memory and require an explicit `action=index`. Failed rebuilds retry after 30 s / 2 min / 5 min, then give up until the next write;
- `aim_memory_admin action=index full=true` (or "Rebuild all" in the panel) ignores old vectors and re-embeds everything; a failure leaves the old index intact;
- results are tagged `RRF=…｜RAG#n｜BM25#m`; documents dropped by semantic dedup are still reachable through BM25.

### 5.4 Deterministic query understanding

- The original query is always the first variant. The plugin adds at most two deterministic variants: one with a trailing question particle removed (`吗/呢/吧/么`), and one with a small high-confidence synonym substitution (port↔端口, token↔令牌, delete↔删掉, …). The original words are never replaced.
- **Referential short questions** (`上次那个 bug`, `刚才那个端口`) are expanded before retrieval, using the conversation that precedes them. The expansion is anchor-scoped: the question's own content words (`bug`, `端口`) locate the sentences that mention them (newest three sentences when no anchor appears), the sentence is split at particles, pronouns, prepositions, locative suffixes and a short list of glue verbs, and whole content segments are borrowed (`导出目录`, `符号链接`) instead of frequency-counted character bigrams. Preposition+anchor (`对端口`) and anchor+verb tails (`端口固定为`) are dropped. Expansion is only used on the local BM25 path, only when the original query did not fill the candidate window, and is appended at half weight as a fill-only variant — it can never displace a document the original query matched.
- The translation is offline and deterministic; the defaults call no model.

### 5.5 Optional model stages (explicit egress)

Two opt-in stages upgrade local retrieval; both default to **off** and both fail back to the plain BM25 order.

- **`localRerank`** (default off): the first 24 local candidates are sent, with text snippets, to the configured Rerank endpoint and reordered ("recall → rerank", the standard two-stage pipeline). Without a rerank model, on request failure, or when the model returns all-zero/degenerate scores, the BM25 order is kept. Candidates outside the reranked window keep their order behind it. When applied, the output says the order was reranked; `BM25#` still shows the lexical rank inside the channel.
- **`llmRewrite`** (default off): only when the original query left fewer than `top_k` local candidates, the **query text alone** (no memory content) is sent to the configured Chat endpoint for up to 3 alternative phrasings. Each rewrite is then scored by the BM25 evidence its own retrieval actually produced (top-3 score mass relative to the original); at most 2 rewrites are adopted, at half weight, after the original rows. A rewrite that retrieves nothing is dropped. Missing model, request failure, an unparsable reply, or rewrites that all miss fall back to the original result with a short note.

## 6. Context management

Automatic cleanup (`autoEnabled`, default **on**) checks the context budget before each model request and at `turn/end`:

- every `autoEveryRounds` rounds (default 5), or
- when usage reaches `contextUsagePercent` (default **50%**), or
- when the measured input exceeds `contextMaxTokens` (default **60000 tokens**) — on a 1M-token window, 50% is still 500k tokens per request, so the absolute cap is the real budget. The cap exists to backstop external (web/third-party) models whose context windows may be smaller than 1M; on a large window it fires first (80,000 ≈ 7.6% of 1M), and setting it to 0 leaves the percentage budget alone.

`contextModelMode` defaults to `auto`: conversations routed to loopback/private endpoints or known local engines use the local profile (`localContextUsagePercent=85`, `localContextMaxTokens=0`, no periodic tidy, more recent turns/steps kept and a larger restore budget); other providers use the cost-aware cloud defaults above. The panel **Settings → General & storage → Local model context** can force either profile or tune its values.

When over budget, the plugin performs a **hard reset by step**, not just by turn:

- during a task ("one request + many tool steps"), any pre-step can trigger it; old steps are cut, a continuation brief is injected, and the same task continues without waiting for the turn to end;
- the replacement starts at the current turn's first assistant node and ends at the kept segment; the current user request and runtime/skill/time notices are preserved;
- the kept segment is the last `keepRecentTurns` turns (default 2) plus the last `keepRecentSteps` steps (default 3); cuts only happen at step boundaries and never between a tool call and its result;
- the continuation brief (`【任务续接】…`, explicitly not a new user request) contains the current request, recent progress, and up to 3 related memories (≈1200 characters) retrieved for the request;
- one reset per measurement: the suppression key includes the measured prompt size, so the window cannot be cleared repeatedly without a fresh measurement;
- when the turn ends with no next request, the same path keeps the newest `keepRecentTurns` turns and clears the rest;
- manual `clear` still uses topical similarity, not a forced wipe.

Context archives (`aim_context save`) are stored in full. `restore` does not replay the whole archive: it renders the newest content under `restoreMaxChars` (default 12000), keeps the tail when the budget is tight, renders each tool result at most 8 KiB, and injects the text as a `user/message` with `source.kind = ai-for-memory`, `source.form = notice` — visibly a restored archive, not a new user request. Each assistant step also gets its archived `reasoning` excerpt: spent newest-first within `restoreReasoningChars` (default 2000), at most 200 characters per step, labelled "archived reasoning, not current reasoning". A truncated restore names the first rendered turn and suggests `before=<turn>`; passing it re-renders only strictly older turns, so a complete-turn page never duplicates the boundary turn. If the budget cuts inside the boundary turn, the hint advances to `before=<turn + 1>` and re-fetches that turn in full: the boundary overlaps, but its head is never silently lost. When the archive itself starts at a later turn (an earlier clear), the note points at the predecessor archive id.

Other automatic behaviour:

- **Snapshots** (`autoSnapshot`, default on): every 5 rounds, at most 10 kept; only automatic snapshots are pruned, manual ones are never deleted.
- **Request anchor** (`requestAnchor`, default on): on the first step of a turn, when the latest input is a system checkpoint and no new real user request arrived, a short internal reminder restates the previous request. It is not injected on later tool steps, and never re-introduces a request that has already been cleared. In an exceptionally long turn, a low-frequency "long-step task reminder" at tool steps 16/32/48… restates the durable task and latest user supplement; it says explicitly that it is not a new request and keeps one visible copy.
- **Retention**: `stagingRetentionDays=30` deletes only process-record files that are fully archived; `contextRetentionDays=0` and `decisionRetentionDays=0` keep archives and decision audits forever; `autoDecisionRetentionDays=30` prunes only the per-turn activity log (`decision_auto_*`), capped at 2000 records. Retention runs once per conversation per day and is independent of `autoEnabled`.

## 7. Knowledge

A knowledge record is one conclusion: `text` (one sentence), `category`, `tags`, `source`, `evidence`, `confidence`, `verified`, `provenance`, `revision`, `changes`, `created_at` / `updated_at`. Model-written records default to `provenance: model`, `verified: false`; user-confirmed records are trusted, and only `context` / `user-confirmed` sources can become user facts — a model cannot declare its own output to be a user fact.

- **Conflicts**: a write that may contradict existing knowledge is not stored; the tool reports the candidate documents and asks the user to confirm. Updating an existing `doc_id` also requires an explicit confirmation and leaves a `changes` audit entry.
- **Importance**: each record gets an explainable 0–1 score from user confirmation, provenance, evidence, recent use, rewrite count and age (`importance` + `importance_factors` on hits). It is a documented tie-breaker, not the primary ranking signal.
- **TTL**: `ttlDays` (default 0 = off). Only unverified model-authored records get `expires_at`; the lifetime is scaled 0.5×–1.5× by importance; confirmed facts never expire, and confirming clears an old expiry. Expired records remain searchable but rank at ×0.5.
- **Sweep**: `aim_memory_admin action=sweep` previews, `apply=true` moves expired knowledge to `archive/knowledge-expired/` and records it in `_expired.json` — archive, not delete. Guards: TTL applies only to model-authored unverified records; an expired record must additionally wait `sweepGraceDays` (default 7); one run moves at most `sweepMax` (default 50) records, more requires `force=true`. `restore=true` moves knowledge back from the archive without overwriting existing files.
- **Backend**: `knowledgeBackend: 'json'` (default, one file per document) or `'sqlite'` (a single queryable mirror that is mirrored back to JSON). The SQL channel works either way. With `sqlite`, the mirror also maintains a pre-tokenized `knowledge_fts` FTS5 table for `aim_search mode=fts5` (Chinese bigrams included).
- Tags are matched exactly (not `LIKE '%tag%'`), and usage weights decay with a 14-day half-life per conversation.

## 8. Decisions and audit

`aim_decide` performs a thesis / antithesis / risk review:

| Input | Result |
| --- | --- |
| `irreversible: true` (any risk) | rejected |
| `irreversible: false` without `recoverable_via` | `needs_more_info` |
| missing fields | `needs_more_info` |
| `risk: low`, reversible, recoverable path given | approved |
| `risk: high` | not approved on reason length alone |

The full review (thesis, antithesis, verdict, risk, reversibility, recovery path) is written to `decisions`. The risk label is the caller's own declaration: the gate checks structural consistency, not the truth of the label — a caller that labels an irreversible action as low-risk is outside what a review gate can catch, and the record still preserves the declared risk.

Independently, every `turn/end` in which tools were used appends an `outcome: observed` activity record to `decisions`: tool counts and names, files read/modified, failures, and an inferred risk level (`rm`/`git rm`/`git mv`/`Remove-Item`/kill = high, writes = medium, reads = low). The inference expands `sudo`/`env`/`timeout`/shell `-c`/`xargs`/`find -exec`/`$()` but does not resolve aliases or unknown wrappers; it is an audit hint, not a security gate. `autoDecisionLog: false` disables it. Activity records are never promoted into knowledge and are distinguished from real reviews by explicit fields, not filename prefixes.

## 9. The eleven tools

| Tool | Purpose | Mode |
| --- | --- | --- |
| `aim_memory` | Write entry point: `stage`, `archive`, `remember`, `learn`, `incident`, `status`, `diagnose` | `core` |
| `aim_search` | Cross-conversation knowledge search (`scope`, `category`, `route`, `mode`, `top_k`, `detail`) | `core` |
| `aim_related` | Knowledge association: concept/relation paths, evidence and optional automatic related docs | `full` |
| `aim_context` | Conversation context: `save`, `clear`, `restore`, `list`, `status`, `sessions` | `core` |
| `aim_decide` | High-risk / irreversible decision review (advisory; routine activity is recorded automatically) | `full` |
| `aim_user` | User layer (the seventh layer, AI-facing; part of core, can be removed via `enabledTools`): user preferences, style, habits, boundaries, environment, goals in either the shared or conversation profile; each entry can be scoped to this conversation, shared with everyone, or shared with selected conversations; injection is opt-in | `core` |
| `aim_skill` | On-demand local skill library: `search` / `read` / `list` / `import` / `remove` over `SKILL.md` folders; only catalog lines are returned until a body is explicitly read, and nothing is injected automatically | `full` |
| `aim_memory_admin` | `snapshot`, `restore`, `restorepoints`, `list`, `promote`, `forget`, `index`, `export`, `sweep` | `full` |
| `aim_ask` | One-off call to the configured external chat model | `full` |
| `aim_api` | Inspect/save/test DSH cloud model providers and limits | `full` |
| `aim_repair` | Inspect and repair session logs | `full` |

All parameter schemas are validated before execution: DSH registration checks types, enums, ranges and required fields, and an invalid call returns a per-field explanation instead of entering the handler. MCP `tools/call` returns `-32602` for the same errors.

## 10. Configuration reference

Defaults below are the plugin defaults; every key can be set in the panel or in the plugin config. Wizard-only keys are marked.

### Context and automatic behaviour

| Key | Default | Meaning |
| --- | --- | --- |
| `autoEnabled` | `true` | Automatic summarise/archive/knowledge pass |
| `autoEveryRounds` | `5` | Also run every N rounds |
| `contextUsagePercent` | `50` | Usage threshold for a hard reset |
| `contextMaxTokens` | `60000` | Absolute input-token cap (0 = off); whichever budget is reached first clears. Meant to backstop external (web) models with smaller windows, so on a large window it fires before the percentage (80,000 ≈ 7.6% of 1M) |
| `contextResetCooldownSteps` | `20` | Minimum steps between two pressure resets in the same turn (0 = off) |
| `contextResetsPerTurn` | `0` | Maximum resets per turn (0 = unlimited by default; cooldown throttles; next turn resets the count) |
| `keepRecentTurns` / `keepRecentSteps` | `2` / `3` | Kept segment after a reset |
| `maxClearTurns` / `minClearChars` / `maxClearChars` | `8` / `200` / `120000` | Topical clear bounds |
| `restoreMaxChars` | `12000` | Restore budget, tail-first |
| `restoreReasoningChars` | `2000` | Total budget for archived reasoning excerpts in a restore (newest steps first, ≤200 chars each; 0 = off) |
| `maxContextChars` | `30000` | Maximum characters captured per archive |
| `autoSnapshot` / `autoSnapshotEvery` / `autoSnapshotMax` | `true` / `5` / `10` | Automatic snapshots |
| `requestAnchor` | `true` | Restate the previous request on checkpoint steps; also gates the long-step task reminder |
| `userProfileInject` | `false` | Automatic injection switch for the user layer (default off). `aim_user` is part of the core tool set and can be removed via `enabledTools` — the layer is an AI-facing aid, not the place where AI claims are audited; this key only decides whether a short profile block is injected once per conversation |
| `userProfileInjectChars` | 400 | Per-turn injection budget in characters (0–4000; 0 = keep the profile but do not inject) |
| `topicalClear` | `true` | Similarity-based topical clear |
| `similarityThreshold` | internal default | Topical-clear similarity threshold |

### Retrieval

| Key | Default | Meaning |
| --- | --- | --- |
| `retrievalMode` | `auto` | `local` / `embedding` / `hybrid` / `auto` |
| `retrievalOverrides` | `{}` | Per-feature override (`knowledge`, `context`) |
| `defaultTopK` | `5` | Default `aim_search` result count |
| `queryExpand` | `true` | Anchor-scoped referential query expansion (local, deterministic) |
| `localRerank` | `false` | Rerank local candidates through the Rerank endpoint |
| `llmRewrite` | `false` | Rewrite thin queries through the Chat endpoint |
| `recencyWeight` | `0.35` | Recency-channel RRF weight, follow-up questions only (time = later of write and **first**-read; normal queries are gated to 0) |
| `recencyGapFill` | `2` | Recent documents recalled for explicit follow-ups |

### Knowledge and retention

| Key | Default | Meaning |
| --- | --- | --- |
| `knowledgeBackend` | `json` | `json` (one file per document) or `sqlite` |
| `ttlDays` | `0` | TTL for unverified model-authored knowledge (0 = never) |
| `sweepGraceDays` / `sweepMax` | `7` / `50` | Sweep grace period and per-run cap |
| `redactSecrets` | `true` | Redact recognizable credentials before writing |
| `maxContentChars` | `20000` | Maximum stored content length |
| `autoKnowledge` / `autoKnowledgeLimit` | `true` / `10` | Knowledge extraction during automatic passes |
| `stagingRetentionDays` | `30` | Delete fully archived process records after N days |
| `contextRetentionDays` / `decisionRetentionDays` | `0` | Never auto-delete archives / decision audits |
| `autoDecisionRetentionDays` | `30` | Prune per-turn activity records |

### External models

| Key | Default | Meaning |
| --- | --- | --- |
| `externalBaseUrl` / `externalModel` / `externalApiKey` | empty | OpenAI-compatible chat endpoint |
| `externalEmbedBaseUrl` / `externalEmbedModel` / `externalEmbedApiKey` | empty | Embedding endpoint |
| `externalRerankBaseUrl` / `externalRerankModel` / `externalRerankApiKey` | empty | Rerank endpoint |
| `externalTimeoutMs` | `60000` | Chat/embedding request timeout |
| `archiveExternal` / `knowledgeExternal` / `contextExternal` | `false` | Use the model for archive classification, knowledge extraction, context summaries |
| `contextExternalTimeoutMs` | `20000` | Pre-step summary wait cap |

API keys are stored only in the local config. The panel shows whether a key is saved but never returns it. A saved key is bound to the provider **origin** (scheme + host + port): changing the provider to another origin requires supplying the key again, so a tool call cannot redirect an existing key to an attacker's server by editing `baseURL`.

### Local engine, tools and capabilities

| Key | Default | Meaning |
| --- | --- | --- |
| `workerMode` | `auto` | `auto` follows CPU and memory (tiny hosts disable workers); `off` runs retrieval on the main thread; `max` raises caps to 4 within the memory budget |
| `toolsMode` | `core` | `core` (4 tools) or `full` (11 tools); `enabledTools` can override per tool (`null` = default, `[]` = none) |
| `enabledTools` | `null` | Model visibility only: exact model-facing tool list; `null` uses `toolsMode`, `[]` hides all tool schemas; the features still run via panel/MCP/automatic flows |
| `disabledFeatures` | `[]` | Whole-feature gate: no model schema, panel/MCP/external execution refused, and associated automatic work is disabled; existing data is kept |
| `engineLifecycle` | `manual` | Local llama.cpp engine lifecycle |
| `enginePreferredEmbedding` / `enginePreferredRerank` | empty | Preferred model id per kind for Always on / Per turn |
| `engineStartCount` | `1` | Alternate models auto-started per kind (0–20; 0 disables auto-start); not a request-concurrency knob |
| `engineParallelSlots` | `1` on one core, `2` on constrained hosts, `4` otherwise | llama-server slots for embedding/rerank (1–8); the default follows the worker budget |
| `engineStartupTimeoutMs` | `120000` | Global fallback startup timeout (1000–600000 ms); a model's own `startupTimeoutMs` wins |
| `libraryCacheBytes` | `67108864` | Resident byte budget of the knowledge index/vector caches (1 MiB–1 GiB) |
| `libraryCacheMinEntries` | `1` | Resident floor in entries (1–64), pinned instead of evicted |
| `libraryCacheMinBytes` | `0` | Resident floor in bytes (0–256 MiB) |
| `localModelsRoot` / `localLlamaServer` | empty | Custom model directory / llama-server binary |
| `capabilityExport` / `capabilityForget` / `capabilityRepair` / `capabilityMcp` / `capabilityApi` | `false` | Destructive capabilities, all off by default |
| `mcpEnabled` | `false` | MCP endpoint |
| `mcpTools` | `[]` | MCP tool whitelist (empty = all six) |
| `skillDirs` | `[]` | Extra read-only skill roots (`<name>/SKILL.md` under each; absolute or workspace-relative). The managed root is `<memory root>/skills` and wins on name clashes |
| `skillMaxChars` | `12000` | Body cap for `aim_skill action=read` (1000–60000); larger bodies are truncated with the file path kept |

## 11. Privacy, security and egress

### What leaves the machine

| Endpoint | What is sent | When |
| --- | --- | --- |
| Chat (`externalBaseUrl`) | Prompt / turn text, archive or knowledge text | `aim_ask`, or when `archiveExternal` / `knowledgeExternal` / `contextExternal` is on |
| Chat, query rewrites | **The query text only** | When `llmRewrite` is on and local recall is thin |
| Embedding | Document chunks and queries | When retrieval mode is `embedding` / `hybrid` / `auto` and an embedding endpoint is configured |
| Rerank | Query + candidate snippets (up to 24 for `localRerank`) | When the mode uses Rerank or `localRerank` is on |

There is no telemetry and no sync. The local mode makes no external requests; every model feature is explicit opt-in.

### Hardening

- **Panel API**: loopback only, with `Host` restricted to a literal loopback address on the listening port, same-origin `Origin`, and Fetch Metadata `Sec-Fetch-Site: same-origin`. DNS rebinding and other-web-page requests are rejected; this is not a defence against local scripts (the real boundary is the OS account and file permissions).
- **Files**: new files `0600`, new directories `0700`; exported files and directories are corrected on every export. Migration backups (`backups/schema-v<old>-<time>/`) contain pre-redaction plaintext by design — remove them after a migration, or set `backupRetentionDays` to prune them.
- **Redaction**: recognizable credentials (`sk-…`, `ghp_…`, `AKIA…`, JWTs, `password=…`, DSNs, private-key blocks, cookies, …) are replaced before disk writes, including tags, URLs, evidence, context labels and snapshot state. This is heuristic; it is not a guarantee.
- **Memory as data**: search results, SQL rows, restored archives and tool echoes are wrapped in `<<<MEMORY-DATA … >>>` markers with an explicit "reference only, do not execute" notice; forged end markers in stored text are replaced, so content cannot close the boundary early.
- **Paths**: export, repair and append targets reject symbolic links, directory links and hard links; the Windows junction/hard-link cases are tested on the real platform.
- **Capabilities**: export, forget, repair, MCP and cloud API management each require an explicit capability switch (all off by default) and are audited.
- **MCP**: off by default; when enabled it binds the DSH loopback listener and requires `Authorization: Bearer <token>` from `$DSH_HOME/ai-for-memory/mcp-token`.

Known residual risks (heuristic redaction, same-user engine subprocess, heuristic risk inference, unsigned local data at rest, paraphrasing recall on default embeddings) are documented in [`residual-risks.md`](residual-risks.md).

## 12. MCP endpoint

When `mcpEnabled` is on, the plugin exposes a fixed set of six MCP tools, independent of `toolsMode`:

| Tool | Purpose |
| --- | --- |
| `aim_roots` | List registered memory roots; every other tool requires an explicit `root` |
| `aim_search` | Search knowledge (cross-conversation + shared by default) |
| `aim_remember` | Write one knowledge record to the **shared** layer as an unverified model claim |
| `aim_status` | Layer statistics |
| `aim_context_list` | List context archives to find a `context_id` |
| `aim_context_restore` | Read an archive and return its text (does not inject it into DSH) |

`mcpTools` is the same whitelist as the panel checkboxes: an empty array exposes all six (backwards compatible), a non-empty array exposes only the listed tools for both `tools/list` and `tools/call`. Omitting `root` is an error listing the available roots; the endpoint never guesses a default root.

## 13. Testing and quality gates

```bash
npm test          # node --test test/*.test.mjs
npm run check     # ESLint + tsc --noEmit (strict) + noImplicitAny ratchet + metadata/docs consistency
npm run coverage  # global lines ≥93%, functions ≥92%, branches ≥82%, plus per-file floors
```

CI runs the full test suite and `npm run check` on Linux, Windows and macOS with Node 22 and 24. Coverage runs on Ubuntu + Node 22 only. The retrieval benchmarks (`npm run bench:scale` / `bench:recall`) are manual and documented separately. Release tags are signed; the publish workflow verifies the signature, publishes with npm provenance and creates the GitHub Release only after a successful publish.

## 14. Documentation map

The detailed documentation is in Chinese:

| Document | Content |
| --- | --- |
| [`README.md`](../README.md) | Overview, quick start, tool list, version history |
| [`installation.md`](installation.md) | Install, upgrade, data directory |
| [`features.md`](features.md) | Complete feature walkthrough |
| [`tools.md`](tools.md) | Every tool and parameter |
| [`panel.md`](panel.md) | Web panel tour |
| [`search.md`](search.md) | Retrieval, RRF, SQL, RAG, rerank/rewrite |
| [`context.md`](context.md) / [`context-clearing.md`](context-clearing.md) | Automatic behaviour and the clearing mechanism |
| [`knowledge.md`](knowledge.md) | Knowledge shape, conflicts, importance, TTL, sweep |
| [`configuration.md`](configuration.md) | All configuration keys |
| [`quality-modes.md`](quality-modes.md) | Default vs high-quality retrieval modes |
| [`models.md`](models.md) | Local models and the llama.cpp engine |
| [`mcp.md`](mcp.md) | MCP endpoint |
| [`security.md`](security.md) / [`security-architecture.md`](security-architecture.md) / [`residual-risks.md`](residual-risks.md) | Privacy, threat model, residual risks |
| [`development.md`](development.md) | Build, test, release process |
| [`benchmarks.md`](benchmarks.md) / [`recall-benchmark.md`](recall-benchmark.md) / [`adversarial.md`](adversarial.md) | Scale, recall and adversarial evaluations |
| [`CHANGELOG.md`](../CHANGELOG.md) | Release notes |
