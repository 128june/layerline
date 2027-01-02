# Amplify Gen 2 migration — design, boundary, rollout

Status: **deployed (2026-12-30).** The Amplify Gen 2 backend now runs
with the live site at layerline.amplify.app: the committed
`amplify_outputs.json` (from the deployed backend stack) points the
front end at Cognito auth, the AppSync + DynamoDB `Run` read model
(guest read-only), and the authenticated `ingestRun` mutation, and
`amplify.yml` runs `pipeline-deploy`. The legacy public `POST /ingest`
and `GET /runs` Function URLs are retired: `apiEndpoint` and
`serveApiEndpoint` are empty in `config.js`, leaving only the stateless
fetch-proxy and pseudonymize helper URLs. The design notes, local
verification and rollout plan below are kept as written for history —
those rollout steps were carried out from 2026-12-30 (deploy, build-spec
switch, endpoint retirement in `config.js`), and the live site was
re-checked on 2027-01-02 (sign-in gate on writes, guest read of the run
history). The front-end bundle still degrades to demo
mode when `amplify_outputs.json` is absent.

## Why

Two judging gaps, one move:

1. **Amplify was only the host.** The backend (Lambda, S3, DynamoDB)
   was hand-deployed, so "creatively uses Amplify" was weak. Gen 2
   declares auth, data, storage and functions in TypeScript under
   `amplify/` and Amplify provisions them (Cognito, AppSync +
   DynamoDB, S3, Lambda) in the same pipeline that deploys the site.
2. **Write endpoints were unauthenticated.** Public Function URLs
   with rate limiting are a brake, not a lock — a poor look for a
   security-boundary product. The `ingestRun` mutation requires a
   signed-in Cognito user; AppSync rejects anonymous writes before
   any Lambda runs.

## What Amplify manages vs what stays hand-managed

| Layer | Owner | Notes |
|---|---|---|
| Hosting + CI/CD | Amplify | Existing app, `pipeline-deploy` added at rollout |
| Auth (email sign-in) | Amplify `defineAuth` | Cognito user + identity pools |
| Run history read model | Amplify `defineData` | AppSync + DynamoDB; owner CRUD, guest read-only |
| Mart artifact exports | Amplify `defineStorage` | Published conformed/aggregate exports only |
| Ingest function | Amplify `defineFunction` | Authenticated mutation handler; reuses `backend/api` |
| Raw bucket (originals) | Hand-managed | Bucket policy: no deletes, ingest role only |
| Boundary mart bucket | Hand-managed | Conformed/aggregate derivation target |
| Crosswalk table | Hand-managed | daily_hash → gif, TTL; boundary-internal |
| Salt secret | Hand-managed | Secrets Manager; read by ingest function only |
| Fetch proxy, pseudonymize demo | Hand-managed (for now) | SSRF-guarded; retire or fold in later |

The split is deliberate. The assets whose compromise breaks the
product's claim — originals, crosswalk, salt — keep their existing
policies and are **imported by name** in `amplify/backend.ts`, which
grants exactly one principal (the ingest function) the same access
the old ingest Lambda role had. No serving path (guest read, owner
read, storage rules) receives any grant on them. The boundary claim
is unchanged: serving cannot return originals because it cannot
read them.

## Request flow after rollout

- Anonymous: sample + USGS browser demo (unchanged), Step 3 run
  history via guest read on the `Run` model.
- Signed in: Step 1 ingest calls `client.mutations.ingestRun`
  (userPool mode) → AppSync authorizes → ingest Lambda runs the
  shared boundary handler in ingest mode → original stored
  byte-for-byte in the raw bucket, conformed/mart derived, run
  metadata written to the boundary runs table **and** the Amplify
  `Run` read model.
- The public `POST /ingest` and `GET /runs` Function URLs are then
  retired (config.js endpoints emptied, URLs deleted), closing the
  unauthenticated-endpoint flaw rather than documenting around it.

## Local verification (done)

- `npm run typecheck` — Amplify backend + client bridge, clean.
- `npm run build:client` — esbuild bundle; without
  `amplify_outputs.json` it reports `configured=false` and the demo
  runs exactly as before (verified in Node).
- `npm test` — 65 checks (engine 28, USGS 7, fetch-proxy 15,
  pseudonymize 5, api 10), sample baseline 367 → 362 + 5, gif 42.

Not verified locally: actual provisioning, Cognito email flow,
AppSync authorization behavior, owner-field format on
function-created Run records. Those need the sandbox step below.

## Rollout order (each step needs user approval)

1. **Sandbox deploy** (creates real AWS resources in
   ap-southeast-2): set boundary env vars, then
   `npx ampx sandbox --once` with AWS credentials. Verify sign-up,
   sign-in, an authenticated ingest, guest history read, and that
   an anonymous `ingestRun` call is rejected.
2. **Console prep**: attach the Amplify backend deploy service role
   (`AmplifyBackendDeployFullAccess`) to the existing Amplify app;
   set branch env vars `LAYERLINE_RAW_BUCKET`,
   `LAYERLINE_MART_BUCKET`, `CROSSWALK_TABLE`, `RUNS_TABLE`,
   `LAYERLINE_SALT_SECRET_ARN`.
3. **Build spec switch**: replace `amplify.yml` with the Gen 2
   version below (backend `pipeline-deploy`, frontend
   `npm ci && npm test && npm run build:client`, artifacts include
   `amplify-client.js`). Push only after steps 1–2, or the live
   build fails.
4. **Verify live**: sign in on layerline.amplify.app, ingest, see
   the run in Step 3; confirm anonymous ingest is refused and the
   demo still runs signed-out.
5. **Retire public endpoints**: empty `apiEndpoint` /
   `serveApiEndpoint` in config.js, delete the ingest/serve
   Function URLs, update README/article to present tense.

```yaml
# Proposed amplify.yml (Gen 2) — do not commit before rollout step 2
version: 1
backend:
  phases:
    build:
      commands:
        - npm ci --cache .npm --prefer-offline
        - npx ampx pipeline-deploy --branch $AWS_BRANCH --app-id $AWS_APP_ID
frontend:
  phases:
    build:
      commands:
        - npm ci --cache .npm --prefer-offline
        - npm test
        - npm run build:client
  artifacts:
    baseDirectory: .
    files:
      - index.html
      - styles.css
      - config.js
      - engine.js
      - usgs-snapshot.js
      - amplify-client.js
      - app.js
      - dots.js
  cache:
    paths:
      - .npm/**/*
      - node_modules/**/*
# customHeaders: keep the existing block; connect-src already
# allows https: (AppSync/Cognito endpoints included).
```

## Cost note

Cognito, AppSync and the extra DynamoDB table are within/near free
tiers at demo scale; the estimate stays roughly US$0–1/month. The
CDK execution role created by Amplify backend deploys has broad
permissions by default — acceptable for the hackathon account,
worth narrowing (permissions boundary) for production.
