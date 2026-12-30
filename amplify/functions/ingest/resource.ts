import { defineFunction } from '@aws-amplify/backend';

/**
 * Authenticated ingest function (Amplify Gen 2, defineFunction).
 *
 * This Lambda is the only write path into the boundary once the
 * Gen 2 backend is deployed: it is reachable solely through the
 * AppSync `ingestRun` mutation, whose authorization rule is
 * allow.authenticated(). There is no Function URL and no public
 * endpoint to abuse — the unauthenticated demo endpoints retire
 * when this ships (see docs/amplify-gen2-migration.md).
 *
 * The handler reuses backend/api (the same code the hand-deployed
 * Lambdas run) in ingest mode, so raw preservation, co-register,
 * crosswalk and mart derivation cannot drift between deployments.
 * resourceGroupName 'data' joins the data stack: the handler writes
 * the Run read-model record through the Amplify data client
 * (allow.resource in amplify/data/resource.ts) without a circular
 * dependency or manual table grants.
 *
 * Boundary stores stay hand-managed (raw bucket, mart bucket,
 * crosswalk table, salt secret): backend.ts imports them by name
 * from environment variables and grants this function — and only
 * this function — access. The serving path never receives those
 * grants, exactly as with the ingest/serve role split before.
 */
export const ingestFunction = defineFunction({
  name: 'layerline-ingest',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 60,
  memoryMB: 512,
  resourceGroupName: 'data',
  environment: {
    LAYERLINE_MODE: 'ingest',
  },
});
