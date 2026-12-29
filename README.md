# Layerline — Seal the personal data. Serve the mart.

A pseudonymization boundary for data pipelines, built for the
[AWS Amplify Your Ideas hackathon](https://builder.aws.com/build/hackathons)
(workplace-efficiency track, deadline 2027-01-16 16:59 KST).

**The problem.** I work in data engineering. The hardest part is personal
data: after every security incident, any analytics serving that touches
personal data must meet the full security bar of a personal-data processing
system — so teams stop serving data at all. Statistics and analysis stall
not because the data is missing, but because touching it is too risky.

**The answer.** Draw a narrow boundary. Plaintext stays inside; only
pseudonymized data flows out to the conformed layer and mart, where analysts
can query freely. The system you must defend like a vault shrinks to the
boundary.

Terminology, precisely: replacing `member_key` with a `gif` pseudonym is
**pseudonymization**, not encryption. Encryption applies inside the boundary
(raw data and crosswalk encrypted at rest, KMS in production). Pseudonymized
data remains personal data — the win is a smaller blast radius, not an
exemption. Processing purpose is statistics/analysis; in Korea this aligns
with the pseudonymized-information provisions of the Personal Information
Protection Act (Art. 28-2: statistics/research use without consent;
Art. 28-4: additional information — here the crosswalk and salts — kept
separately). Re-identification is out of scope by design.

## Architecture

```mermaid
flowchart TB
    subgraph L0["L0 · Raw (immutable)"]
        raw[("ev_member<br/>member_key = plaintext")]
    end
    subgraph L1["L1 · Pseudonymization boundary"]
        ext["Extract plaintext → temp area<br/>(deleted after run)"]
        co["co-register (writer)<br/>daily_hash = HMAC(salt_D, member_key)<br/>reproduce D-1…D-7 hashes → crosswalk lookup"]
        tr["transform (reader)<br/>join crosswalk → gif<br/>delete · generalize"]
        salt["Daily salt, 7-day rolling<br/>(KMS / Secrets Manager)"]
        xw[("crosswalk<br/>daily_hash → gif<br/>expired entries pruned")]
        ext --> co --> tr
        salt -.-> co
        co <--> xw
        xw --> tr
    end
    subgraph L2["L2 · Conformed → Mart"]
        out[("Pseudonymized data<br/>stable gif → time-series analysis")]
    end
    raw -->|"plaintext IN, boundary only"| ext
    tr -->|"gif only OUT"| out
```

Around the pipeline:

- **Lineage & ontology (light).** Every column is mapped to a concept
  (Member, Event, …) and a sensitivity class (identifier / quasi-identifier /
  general). The lineage graph shows direct identifiers stopping at the
  boundary while `member_key` crosses only as `gif`.
- **Governance (light).** Each column carries a policy — delete, generalize,
  tokenize, keep — plus retention. A policy report lists rejected rows with
  reasons; nothing is silently dropped.
- **Ingestion automation.** Paste a URL (HTML tables are extracted, CSV/JSON
  parsed), paste CSV/TSV/JSON, or upload a file. Columns get a proposed
  sensitivity classification ready for policy attachment. Unknown columns
  default to **review**, never silent pass-through.

## Design decisions

| Decision | Why |
|---|---|
| Daily salt rotation + crosswalk bridge | The hash changes every day, so a leaked hash or salt exposes only its window — yet the same member keeps the same `gif`, so time-series analysis works. Past data is never re-transformed; rotation cost is proportional to today's members. |
| 7-day return window, then forgetting | Return within 7 days and you are the same `gif`; stay away longer and a new `gif` is issued. Linkability is a policy knob, not an accident. |
| Crosswalk entries pruned after the window | Salt rolling only limits blast radius if old `daily_hash → gif` mappings are actually deleted. |
| HMAC-SHA256, not `SHA256(salt + key)` | `member_key` values are low-entropy sequential IDs; with a leaked salt, plain hashing falls to enumeration. HMAC with a managed secret key does not. |
| Random UUID `gif` in production | The pseudonym must not be derivable from the identifier. (The prototype is deterministic for reproducibility.) |
| Writer/reader split | Only co-register touches plaintext and keys. Transform receives `daily_hash` payloads and joins the crosswalk — it cannot see plaintext even if compromised. |
| Idempotent reruns, no backfill after salt disposal | Re-running a day reuses the same `gif`. Once a salt is destroyed, that day cannot be reproduced — a deliberate design decision, stated up front. |
| No login, no re-identification feature | Judges (and analysts) should reach the mart without friction; turning a `gif` back into a person is exactly what the system must not do. |

## Run locally

No build step, no CDN. Open `index.html` in a browser, or serve the folder:

```sh
python3 -m http.server 8000
# http://localhost:8000
```

The demo runs on a built-in synthetic sample: 14 days, 367 raw rows,
including three personas — daily visitor (same `gif` throughout), return
after 3 days (same `gif`), return after 10 days (new `gif`) — plus duplicate
and malformed rows for the quality report.

## Test

```sh
node test/engine.test.js
```

16 checks: SHA-256/HMAC known vectors, same-`gif` continuity, return
inside/outside the 7-day window, window boundary (day+7 vs day+8),
idempotent rerun, plaintext absence in conformed output, generalization,
quality rejects with reasons, crosswalk pruning, ingestion parsers and the
column classifier.

Backend skeleton tests (SSRF guard etc.):

```sh
node backend/fetch-proxy/fetch-proxy.test.js
```

## Repository layout

- `index.html`, `styles.css` — page and styling
- `engine.js` — sample data, pseudonymization engine, ontology/governance
  metadata, ingestion parsers and column classifier (browser + Node)
- `app.js` — lineage graph, timeline scrubber, mart charts, quality/policy
  report, ingestion panel
- `dots.js` — hero dot visualization: one dot per raw row, identifier dots
  dissolve at the boundary, same-gif dots form shapes, shapes settle into
  the age × region mart heatmap; cumulative to the scrubber day
- `config.js` — frontend endpoints (`fetchProxyEndpoint`,
  `pseudonymizeEndpoint`); empty means browser-direct fetch fallback
- `amplify.yml` — Amplify Hosting static deployment config
- `backend/fetch-proxy/` — Lambda that fetches ingestion URLs server-side
  (SSRF-guarded: scheme allowlist, private/metadata IP blocking, redirect
  re-validation, size and timeout limits)
- `backend/pseudonymize/` — Lambda skeleton for the pseudonymization API
  (salt from Secrets Manager, crosswalk in DynamoDB — stubbed, see its README)
- `test/engine.test.js` — engine tests

## Deploy (checklist for the AWS account owner)

Nothing here has been deployed yet; these are the steps to run with your own
AWS account.

1. **GitHub**: create a public repository, push this folder as the repo root.
2. **Amplify Hosting**: connect the repo in the Amplify console (or use the
   AWS Agent Toolkit Amplify skill — keep the session/output as hackathon
   evidence). `amplify.yml` deploys the static files as-is; confirm the
   public URL loads and the demo works end to end.
3. **Fetch-proxy Lambda**: deploy `backend/fetch-proxy/` (Node.js runtime),
   put it behind an API Gateway HTTP API or a Lambda function URL, then set
   `fetchProxyEndpoint` in `config.js` and redeploy. Verify a CORS-blocked
   sample URL now ingests, and that private-IP URLs are rejected.
4. **Pseudonymize Lambda** (optional for the demo, required for the
   production story): deploy `backend/pseudonymize/`, create the DynamoDB
   crosswalk table and the Secrets Manager salt entry per
   `backend/README.md`, set `pseudonymizeEndpoint` in `config.js`.
5. **Cost guardrails**: set an AWS Budgets alert; everything is sized for
   free-tier usage (see the article draft for the estimate).
6. **Submission package**: public URL, repo link, 3-minute demo video,
   English article (500+ words incl. operating cost), workplace-efficiency
   tag, Agent Toolkit evidence.

## Prototype simplifications (production differences)

- Salts/gifs are deterministic in the browser demo; production holds keys in
  KMS/Secrets Manager and issues random UUID gifs.
- The boundary runs in the browser for the demo; production runs it as
  Lambda, with S3 raw storage and DynamoDB metadata/crosswalk.
- Ingestion fetch is browser-side until `fetchProxyEndpoint` is configured,
  so CORS can block it; the UI says so instead of failing silently.
- Sample data is synthetic. No real personal data is used anywhere.
