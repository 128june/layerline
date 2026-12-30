import { createRequire } from 'node:module';
import { Amplify } from 'aws-amplify';
import { generateClient } from 'aws-amplify/data';
import { getAmplifyDataClientConfig } from '@aws-amplify/backend/function/runtime';
import { env } from '$amplify/env/layerline-ingest';
import type { Schema } from '../../data/resource.ts';

/**
 * ingestRun mutation handler.
 *
 * AppSync has already authenticated the caller (the mutation's
 * rule is allow.authenticated()); anonymous writes never reach
 * this code. The boundary work itself is delegated to the exact
 * handler the hand-deployed ingest Lambda runs (backend/api,
 * LAYERLINE_MODE=ingest): raw original stored byte-for-byte,
 * co-register + crosswalk inside the boundary, conformed/mart
 * derived server-side. One codebase, two doors — and this door
 * has a lock.
 *
 * After a successful ingest the run metadata (no plaintext) is
 * written to the Amplify Run read model so Step 3 history is
 * served by defineData, not by a public serve endpoint.
 */

const require = createRequire(import.meta.url);
// backend/api is CommonJS shared with the hand-deployed Lambdas.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createHandler } = require('../../../backend/api/index.js') as {
  createHandler: (deps?: Record<string, unknown>) => (
    event: Record<string, unknown>,
  ) => Promise<{ statusCode: number; body: string }>;
};

const boundaryHandler = createHandler({ mode: 'ingest' });

const { resourceConfig, libraryOptions } =
  await getAmplifyDataClientConfig(env as never);
Amplify.configure(resourceConfig, libraryOptions);
const client = generateClient<Schema>();

interface IngestRunEvent {
  arguments: { payload: unknown };
  identity?: { sub?: string; username?: string; claims?: Record<string, unknown> };
}

export const handler = async (event: IngestRunEvent) => {
  const payload =
    typeof event.arguments.payload === 'string'
      ? event.arguments.payload
      : JSON.stringify(event.arguments.payload ?? {});

  // Drive the shared boundary handler with a synthetic HTTP event
  // so validation, size caps, rate limiting and error codes are
  // identical to the Function URL deployment.
  const res = await boundaryHandler({
    rawPath: '/ingest',
    requestContext: {
      http: { method: 'POST', sourceIp: 'appsync-authenticated' },
    },
    headers: { 'content-type': 'application/json' },
    body: payload,
  });
  const data = JSON.parse(res.body) as {
    run?: Record<string, unknown>;
    error?: string;
    code?: string;
  };
  if (res.statusCode >= 400 || !data.run) {
    // AppSync surfaces only the message; keep it structured enough
    // for the UI to show the boundary's refusal reason.
    throw new Error(
      `${data.code ?? 'INGEST_FAILED'}: ${data.error ?? 'ingest failed'}`,
    );
  }

  const run = data.run;
  const owner =
    event.identity?.username ?? event.identity?.sub ?? undefined;
  const { errors } = await client.models.Run.create({
    runId: String(run.runId),
    source: (run.source as string) ?? undefined,
    filename: (run.filename as string) ?? undefined,
    sourceUrl: (run.sourceUrl as string) ?? undefined,
    rawBytes: (run.rawBytes as number) ?? undefined,
    rawSha256: (run.rawSha256 as string) ?? undefined,
    saltSource: (run.saltSource as string) ?? undefined,
    headers: run.headers ?? undefined,
    subjectKeys: run.subjectKeys ?? undefined,
    stats: run.stats ?? undefined,
    conformedKey: (run.conformedKey as string) ?? undefined,
    aggregateKey: (run.aggregateKey as string) ?? undefined,
    owner,
  });
  if (errors?.length) {
    // The boundary write succeeded; a read-model miss must not
    // fail the ingest. It is logged for backfill from the runs
    // table, which remains the boundary-side record.
    console.error('Run read-model write failed:', errors);
  }

  return { run };
};
