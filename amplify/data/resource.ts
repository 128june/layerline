import { type ClientSchema, a, defineData } from '@aws-amplify/backend';
import { ingestFunction } from '../functions/ingest/resource.ts';

/**
 * Layerline data (Amplify Gen 2, defineData -> AppSync + DynamoDB).
 *
 * Run is the serving read model for ingestion history: metadata
 * only (source, sizes, hash, stats) — never plaintext, never raw
 * rows. The raw originals and the crosswalk stay in the
 * hand-managed boundary stores, outside Amplify's resource graph
 * and outside every serving grant (see backend.ts).
 *
 * Authorization:
 *   - owner: full CRUD on their own runs (userPool mode).
 *   - guest: read-only, so anonymous visitors and judges can see
 *     the Step 3 history (identityPool mode). Run metadata is
 *     non-sensitive by construction.
 *   - ingestFunction (schema-level allow.resource): the boundary
 *     writer creates the Run record after a successful ingest.
 *
 * ingestRun is the authenticated write path. It replaces the
 * public POST /ingest Function URL: AppSync rejects anonymous
 * callers before the Lambda runs, which is the fix for the
 * unauthenticated-endpoint flaw. The payload mirrors the old
 * /ingest body (original text + parse + policies) as JSON.
 */
const schema = a
  .schema({
    Run: a
      .model({
        runId: a.string().required(),
        source: a.string(),
        filename: a.string(),
        sourceUrl: a.url(),
        rawBytes: a.integer(),
        rawSha256: a.string(),
        saltSource: a.string(),
        headers: a.json(),
        subjectKeys: a.json(),
        stats: a.json(),
        conformedKey: a.string(),
        aggregateKey: a.string(),
        owner: a.string(),
      })
      .authorization((allow) => [
        allow.owner(),
        allow.guest().to(['read']),
      ]),
    ingestRun: a
      .mutation()
      .arguments({
        payload: a.json().required(),
      })
      .returns(a.json())
      .handler(a.handler.function(ingestFunction))
      .authorization((allow) => [allow.authenticated()]),
  })
  .authorization((allow) => [allow.resource(ingestFunction)]);

export type Schema = ClientSchema<typeof schema>;

export const data = defineData({
  schema,
  authorizationModes: {
    // Guest reads are the anonymous default (Step 3 history);
    // signed-in calls pass { authMode: 'userPool' } explicitly.
    defaultAuthorizationMode: 'identityPool',
  },
});
