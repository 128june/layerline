# AWS Agent Toolkit — Amplify skill: install & use log

Honest timeline: Layerline's first version was built and deployed on
Amplify Hosting **before** the AWS Agent Toolkit skill was installed.
On 2026-12-30 the official `aws-amplify` skill (v3) was installed and
used to review and harden the existing deployment setup, as recorded
below. Nothing here claims the skill generated the original app.

## Install attempts (2026-12-30)

AWS CLI 2.44.10 was installed in the build environment, then the
official command from the AWS docs was run:

```sh
aws agent-toolkit add-skill --skill-name aws-amplify --region us-east-1 --agent universal
```

It failed in that sandbox environment with
`Failed to connect to proxy URL` (the sandbox egress proxy is not
reachable from the AWS CLI's HTTP client), and
`aws agent-toolkit list-installed-skills` therefore reports no
CLI-installed skills there.

The same skill was then installed from the official source repository
(`aws/agent-toolkit-for-aws`, the repo the Agent Toolkit distributes
skills from) using the skills installer:

```sh
npx skills add aws/agent-toolkit-for-aws/skills --skill aws-amplify -y
# Installed 1 skill
#   .agents/skills
#     ✓ aws-amplify
#       universal (57): Amp, Antigravity, Antigravity CLI +54 more
```

Installed skill: `aws-amplify`, metadata version `3`
(`~/.agents/skills/aws-amplify/SKILL.md`, read in full before use).

To reproduce the canonical proof on a normal machine / CloudShell:

```sh
aws agent-toolkit add-skill --skill-name aws-amplify
aws agent-toolkit list-installed-skills
```

## How the skill was applied (2026-12-30)

The skill's routing rule was applied first: this repo has an
`amplify.yml` and no `amplify.jsonc` / `amplify/backend.ts`, so it is
an Amplify Hosting (Gen 2-era) static site — Gen 3 `amplifygen3`
commands do not apply and were not used.

Deployment review performed against the skill's guidance:

- **Secrets:** `config.js` contains only public Function URLs, no API
  keys or tokens — matches the skill's "never commit secrets / nothing
  secret in browser-visible config" rule. The master secret lives in
  Secrets Manager and is read server-side by the Lambdas only.
- **Security headers / CSP:** `amplify.yml` `customHeaders` set
  `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`, and a
  CSP whose `connect-src` allows the backend Function URLs (currently
  `https:` because the ingestion panel can fall back to fetching a
  user-entered URL directly; tightening to the API origins is recorded
  as follow-up in `amplify.yml`). HSTS is provided by Amplify Hosting
  on the `amplify.app` domain.
- **Build gate:** the Amplify build phase runs the dependency-free
  Node test suites (`node test/engine.test.js && node test/usgs.test.js`)
  before publishing artifacts — the skill's "verify the build locally
  before deploying" guidance, enforced in CI instead.
- **Artifacts:** only the seven static files are published;
  `backend/` and `test/` are excluded from the deployed site, so no
  Lambda code or test fixtures are web-accessible.

Outcome: no deployment-breaking issues found; the CSP tightening note
above is the one recorded follow-up.

## Gen 2 backend built with the skill (2026-12-30)

Following the skill's Gen 2 references (scaffolding, auth-backend,
data-schema, storage, functions, functions-apis, frontend-config,
hosting), the full-stack backend was then defined in TypeScript
under `amplify/`: `defineAuth` (email sign-in), `defineData`
(`Run` read model, owner + guest-read rules, authenticated
`ingestRun` custom mutation), `defineStorage` (mart artifacts),
`defineFunction` (ingest handler reusing `backend/api`), all wired
through `defineBackend()` in `amplify/backend.ts`. Boundary stores
(raw bucket, crosswalk, salt secret) are imported by name via CDK
and granted to the ingest function only. Verified locally:
`npm run typecheck` clean, client bundle builds in demo mode
without `amplify_outputs.json`, 65 existing tests pass. Deployment
(sandbox / pipeline-deploy) is approval-gated; see
`docs/amplify-gen2-migration.md` for the rollout order.

## Official CLI install (2026-12-30)

Run in AWS CloudShell (ap-southeast-2) with the official Agent
Toolkit CLI:

```
$ aws agent-toolkit add-skill --skill-name aws-amplify --region us-east-1 --agent universal
  Installed aws-amplify (v3) to Universal (Codex, Devin, Gemini CLI, OpenCode, Windsurf) — ~/.agents/skills.
$ aws agent-toolkit list-installed-skills --region us-east-1
{
    "skills": [
        {
            "agent": "Universal (Codex, Devin, Gemini CLI, OpenCode, Windsurf)",
            "name": "aws-amplify",
            "path": "/home/cloudshell-user/.agents/skills/aws-amplify/SKILL.md"
        }
    ]
}
```
