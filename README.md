# Layerline — Seal the personal data. Serve the mart.

A pseudonymization boundary for data pipelines, built for the
[AWS Amplify Your Ideas hackathon](https://builder.aws.com/build/hackathons)
(workplace-efficiency track, deadline 2027-01-16 16:59 KST).

**Live app:** https://layerline.amplify.app · **Demo video:** https://youtu.be/gSeuwqWPaDU · **Article:** https://builder.aws.com/content/3OCGxMF4XuPXWAc87NnrSBqAAXD/layerline-seal-the-personal-data-serve-the-mart · **Project:** https://builder.aws.com/project/3OCHFnc7Cye6pvIgOeUPRyfQUE3/layerline

**The problem.** I work in data engineering. The hardest part is personal
data: after every security incident, any analytics serving that touches
personal data must meet the full security bar of a personal-data processing
system — so teams stop serving data at all. Statistics and analysis stall
not because the data is missing, but because touching it is too risky.

**The answer.** Draw a narrow boundary. Plaintext stays inside; only
pseudonymized data flows out to the conformed layer and mart, where analysts
can query freely. The system you must defend like a vault shrinks to the
boundary.

The tokenized column is a policy-chosen **subject key**: a matter of key
composition, not a fixed column. Any identifier column, or a combination
of columns (composite key), can be designated as the key — the USGS
preset designates `event_id`, an ingested table picks its own in the
ingestion panel, and the built-in sample schema's choice is just one
example. Each subject key gets its own crosswalk
namespace, so the same value under two subject keys never resolves to the
same token.

Terminology, precisely: replacing the subject key with a `gif` pseudonym is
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
        raw[("raw events<br/>subject key = plaintext")]
    end
    subgraph L1["L1 · Pseudonymization boundary"]
        ext["Extract plaintext → temp area<br/>(deleted after run)"]
        co["co-register (writer)<br/>daily_hash = HMAC(salt_D, subject_key)<br/>reproduce D-1…D-7 hashes → crosswalk lookup"]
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
  boundary while the subject key crosses only as `gif`.
- **Governance (light).** Each column carries a policy — delete, generalize,
  tokenize, keep — plus retention. A policy report lists rejected rows with
  reasons; nothing is silently dropped.
- **Ingestion automation.** Paste a URL (HTML tables are extracted, CSV/JSON
  parsed), paste CSV/TSV/JSON, or upload a file. Columns get a proposed
  sensitivity classification ready for policy attachment. Pick the subject
  key — any column, or several combined into a composite key — and run the
  table through the boundary: delete/generalize/tokenize policies apply,
  a date column drives daily salt rotation and the 7-day window (no date
  column means a single batch), and unknown columns default to **review**
  (held and dropped), never silent pass-through.
- **Live open-data preset (USGS).** One button — "지금 입수: USGS 지진 피드" —
  fetches the [USGS earthquake feed](https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_week.geojson)
  (last 7 days, updated every minute, no API key, CORS-open) and runs the
  real rows through the same generic boundary pipeline, with `event_id` as
  its subject key: `place`/`url`
  deleted, precise coordinates generalized to a 5° grid, exact time to a
  day + hour bucket, magnitude to a band. The dot scene switches to the
  live data (place/url satellites dissolve, dots gather by reporting
  network, magnitude-band × day mart); statistics cover every row while
  dots are capped at the latest 800, stated in the caption. If the fetch
  fails, an embedded 400-row snapshot (`usgs-snapshot.js`) takes over and
  is badged as an offline snapshot. Earthquake data is **not** personal
  data — the preset demonstrates the pipeline structure on live open data.
  Data: U.S. Geological Survey (USGS), US public domain.

### Amplify Gen 2 backend (deployed)

The full-stack backend is declared in TypeScript under `amplify/`
(Agent Toolkit Amplify skill, Gen 2) and deployed with the Amplify
Hosting site: `defineAuth` (email sign-in, Cognito), `defineData`
(AppSync + DynamoDB `Run` read model — owner CRUD, guest read-only
history), `defineStorage` (published mart artifacts only), and
`defineFunction` (the authenticated `ingestRun` mutation, reusing the
same `backend/api` boundary code). Boundary writes require sign-in;
anonymous visitors run the sample/USGS demo in the browser and can
read the Step 3 run history (guest read) without an account.

The raw bucket, boundary mart bucket, crosswalk table and salt
secret deliberately stay hand-managed with their existing policies;
`amplify/backend.ts` imports them by name and grants only the ingest
function access. No serving path can read originals. The legacy
public `POST /ingest` and `GET /runs` endpoints are retired:
`apiEndpoint` and `serveApiEndpoint` are empty in `config.js`, and
only the stateless fetch-proxy and pseudonymize helper URLs remain.
Design and rollout notes:
[docs/amplify-gen2-migration.md](docs/amplify-gen2-migration.md).

## Pages

The static site is split into hash-routed views that follow the pipeline —
deep-linkable (`#ingest`, `#process`, `#serve`), back-button friendly, and
state-preserving (an ingestion result, the scrubber day, and the USGS dot
scene survive page switches; legacy section hashes like `#lineage` or
`#quality` still resolve to the owning page):

- **Overview** (`#overview`) — the problem, the boundary, the mart, the key
  numbers, and entry cards into each step.
- **Step 1 · Ingest** (`#ingest`) — URL / paste / file / sample CSV / live
  USGS preset, proposed column classification, subject-key selection, and
  the boundary run with its conformed result.
- **Step 2 · Process** (`#process`) — the dot visualization (rows → boundary
  → gif shapes → mart), lineage graph with policy panel, ontology &
  governance, and the 14-day rotating-salt scrubber with crosswalk stats.
- **Step 3 · Serve** (`#serve`) — mart charts and heatmap, quality & policy
  report, and the blast-radius table.

## Design decisions

| Decision | Why |
|---|---|
| Daily salt rotation + crosswalk bridge | The hash changes every day, so a leaked hash or salt exposes only its window — yet the same member keeps the same `gif`, so time-series analysis works. Past data is never re-transformed; rotation cost is proportional to today's members. |
| 7-day return window, then forgetting | Return within 7 days and you are the same `gif`; stay away longer and a new `gif` is issued. Linkability is a policy knob, not an accident. |
| Crosswalk entries pruned after the window | Salt rolling only limits blast radius if old `daily_hash → gif` mappings are actually deleted. |
| HMAC-SHA256, not `SHA256(salt + key)` | Subject-key values are often low-entropy sequential IDs; with a leaked salt, plain hashing falls to enumeration. HMAC with a managed secret key does not. |
| Random UUID `gif` in production | The pseudonym must not be derivable from the identifier. (The prototype is deterministic for reproducibility.) |
| Writer/reader split | Only co-register touches plaintext and keys. Transform receives `daily_hash` payloads and joins the crosswalk — it cannot see plaintext even if compromised. |
| Idempotent reruns, no backfill after salt disposal | Re-running a day reuses the same `gif`. Once a salt is destroyed, that day cannot be reproduced — a deliberate design decision, stated up front. |
| Subject key is a policy choice, not a fixed column | Key composition, not a fixed column: any identifier column (or combination) can be designated as the subject key, each in its own crosswalk namespace. The USGS preset designates `event_id`; ingested tables choose at run time. |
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
node test/usgs.test.js
```

28 engine checks: SHA-256/HMAC known vectors, same-`gif` continuity, return
inside/outside the 7-day window, window boundary (day+7 vs day+8),
idempotent rerun, plaintext absence in conformed output, generalization,
quality rejects with reasons, crosswalk pruning, ingestion parsers
(including duplicate-header and quote edge cases), the column classifier
(including substring false-positive guards), and subject-key
generalization — composite keys, namespace separation (same value under
two subject keys, different tokens), and the generic ingested-table
pipeline (dated window return/forgetting, delete/generalize/review-held,
single-batch mode, run-time composite key).
7 USGS preset checks: classifier policy for every feed column, GeoJSON
conversion, boundary transform (tokenize/delete/generalize, rejects with
reasons, no `place`/`url`/precise-coordinate leakage), magnitude/depth/
coordinate-grid boundaries, mart totals, the 800-dot cap, and the embedded
offline snapshot transforming cleanly.

Backend tests (SSRF guard, boundary, storage API):

```sh
node backend/fetch-proxy/fetch-proxy.test.js
node backend/pseudonymize/pseudonymize.test.js
node backend/api/api.test.js
```

8 storage-API checks: original stored byte-for-byte (including
non-UTF-8 bytes via base64) and immutable, crosswalk persistence
across runs with window expiry, run list/detail serving mart only,
reprocess re-deriving from the stored original, ingest/serve mode
separation (serve path never touches the raw store), input
validation, server/browser pipeline parity, and the DynamoDB/S3
adapter contracts (conditional puts, TTL, `IfNoneMatch`).

## Repository layout

- `index.html`, `styles.css` — page and styling
- `engine.js` — sample data, pseudonymization engine, ontology/governance
  metadata, ingestion parsers and column classifier (browser + Node)
- `app.js` — hash router (Overview / Ingest / Process / Serve), lineage
  graph, timeline scrubber, mart charts, quality/policy report, ingestion panel
- `dots.js` — hero dot visualization: one dot per raw row, identifier dots
  dissolve at the boundary, same-gif dots form shapes, shapes settle into
  the age × region mart heatmap; cumulative to the scrubber day. The USGS
  preset swaps in a second scene (network shapes, magnitude × day mart)
  and back without losing the sample day
- `usgs-snapshot.js` — embedded 400-row USGS snapshot for the preset's
  offline fallback (source and fetch time in the file header)
- `config.js` — frontend endpoints (`fetchProxyEndpoint`, `apiEndpoint`,
  `serveApiEndpoint`, `pseudonymizeEndpoint`); empty means browser mode
  (direct fetch fallback, nothing stored)
- `amplify.yml` — Amplify Hosting static deployment config
- `backend/fetch-proxy/` — Lambda that fetches ingestion URLs server-side
  (SSRF-guarded: scheme allowlist, private/metadata IP blocking, redirect
  re-validation, size and timeout limits)
- `backend/api/` — storage API Lambda, deployed twice with different
  IAM roles: ingest mode stores originals byte-for-byte in a raw S3
  bucket and derives conformed/mart output; serve mode reads mart +
  run metadata only and has no raw access at all
- `backend/pseudonymize/` — sample-schema pseudonymization API
  (salt from Secrets Manager, crosswalk in DynamoDB with TTL)
- `backend/shared/` — boundary logic and storage adapters shared by
  the Lambdas; `backend/iam/` — least-privilege role/bucket policies
- `test/engine.test.js` — engine tests; backend tests live next to
  their Lambdas (`*.test.js`)

## Deploy

The front end is live at **https://layerline.amplify.app** (Amplify
Hosting, ap-southeast-2 — the free plan does not offer Seoul; main
pushes auto-deploy). `amplify.yml` runs Amplify Gen 2 `pipeline-deploy`
for the backend, then `npm test` and `npm run build:client` for the
front end.

The backend is **deployed** in ap-southeast-2 and fronted by the
Amplify Gen 2 backend described above: Cognito auth, the AppSync +
DynamoDB `Run` read model (guest read-only), and the authenticated
`ingestRun` mutation. Behind it stay the hand-managed raw/mart S3
buckets (Block Public Access, SSE, versioning, raw bucket policy),
DynamoDB crosswalk (TTL) + runs tables, a Secrets Manager master
secret, and the `backend/api`, `backend/fetch-proxy/`,
`backend/pseudonymize/` Lambdas. The legacy public `POST /ingest` and
`GET /runs` Function URLs are **retired**: `apiEndpoint` and
`serveApiEndpoint` are empty in `config.js`, and only the stateless
fetch-proxy and pseudonymize helper URLs remain. Details in
`backend/README.md`.

**Demo mode — read before ingesting.** Storing a run requires signing
in: boundary writes go through the authenticated Amplify `ingestRun`
mutation, and AppSync rejects anonymous writes. Without an account the
sample, USGS and pasted tables run only in the browser and nothing is
stored, but the Step 3 run history is readable without an account
(guest read on the `Run` model) — it returns run metadata only, never
originals. **Never submit real personal data to this demo.** The
boundary still applies body/row caps, and the fetch proxy and
pseudonymize demo helpers are public stateless URLs.

Honest limits: sign-in covers the write path only (reads on the `Run`
model are public guest read), and per-function
reserved concurrency is not set because the account concurrency limit
is 10, so the account limit itself is the current cost/abuse ceiling.
**Cost guardrails**: AWS Budgets alert is set; everything is sized for
free-tier usage (Secrets Manager ~US$0.40/month is the first non-free
item). **Submission package** still to finish: 3-minute demo video,
English article (500+ words incl. operating cost),
workplace-efficiency tag, Agent Toolkit evidence.

## Prototype simplifications (production differences)

- Salts/gifs are deterministic in the browser demo; production holds keys in
  KMS/Secrets Manager and issues random UUID gifs.
- The built-in sample still runs the boundary in the browser for a
  reproducible demo; ingested data goes through the deployed Lambda
  implementation (raw originals byte-for-byte in a dedicated S3 bucket,
  conformed/mart in a second bucket, DynamoDB crosswalk with TTL + run
  metadata, ingest/serve IAM separation).
- Ingestion URL fetch goes through the deployed fetch-proxy Lambda
  (SSRF-guarded), so CORS no longer blocks it; if the proxy is
  unreachable the UI falls back to a direct browser fetch and says so.
- Sample data is synthetic. No real personal data is used anywhere.

## License

[MIT](LICENSE) © 2026 128june.

## AWS Agent Toolkit

The official `aws-amplify` skill from the AWS Agent Toolkit was
installed and used to review this deployment; the install log and
review notes are in
[docs/agent-toolkit-proof.md](docs/agent-toolkit-proof.md).
