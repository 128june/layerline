import { defineBackend } from '@aws-amplify/backend';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import * as iam from 'aws-cdk-lib/aws-iam';
import { auth } from './auth/resource.ts';
import { data } from './data/resource.ts';
import { storage } from './storage/resource.ts';
import { ingestFunction } from './functions/ingest/resource.ts';

/**
 * Layerline backend (Amplify Gen 2).
 *
 * Amplify-managed (this file): Cognito auth, AppSync + DynamoDB
 * Run read model, mart-artifact S3 storage, the authenticated
 * ingest Lambda, and Hosting. Declared in TypeScript, deployed
 * by `npx ampx pipeline-deploy` in the Amplify build.
 *
 * Hand-managed boundary stores (NOT Amplify resources): the raw
 * bucket (originals, byte-for-byte), the boundary mart bucket,
 * the crosswalk table (daily_hash -> gif) and the salt secret.
 * They keep their existing bucket policies and role split; this
 * file only imports them by name and grants the ingest function
 * — the single authenticated writer — the same access the old
 * ingest Lambda role had. Nothing in the serving path (guest
 * reads, owner reads, storage rules) receives a grant on them,
 * so the boundary claim survives the migration unchanged:
 * serving cannot return originals because it cannot read them.
 *
 * Import names come from build-time environment variables (set
 * in the Amplify console per branch; see
 * docs/amplify-gen2-migration.md). When unset (local sandbox
 * without the boundary stores), the function deploys without
 * boundary grants and ingest answers SECRET_NOT_CONFIGURED /
 * in-memory meta instead of silently storing real data.
 */
const backend = defineBackend({
  auth,
  data,
  storage,
  ingestFunction,
});

const boundaryStack = backend.createStack('BoundaryStores');
const fn = backend.ingestFunction.resources.lambda as lambda.Function;

const rawBucketName = process.env.LAYERLINE_RAW_BUCKET;
const martBucketName = process.env.LAYERLINE_MART_BUCKET;
const crosswalkTableName = process.env.CROSSWALK_TABLE;
const runsTableName = process.env.RUNS_TABLE;
const saltSecretArn = process.env.LAYERLINE_SALT_SECRET_ARN;

if (rawBucketName) {
  const rawBucket = s3.Bucket.fromBucketName(
    boundaryStack,
    'RawBucket',
    rawBucketName,
  );
  // Append-only originals: put + read for reprocess, never delete.
  // (Bucket policy additionally denies Delete for every principal.)
  rawBucket.grantPut(fn);
  rawBucket.grantRead(fn);
  fn.addEnvironment('LAYERLINE_RAW_BUCKET', rawBucketName);
}
if (martBucketName) {
  const martBucket = s3.Bucket.fromBucketName(
    boundaryStack,
    'BoundaryMartBucket',
    martBucketName,
  );
  martBucket.grantReadWrite(fn);
  fn.addEnvironment('LAYERLINE_MART_BUCKET', martBucketName);
}
if (crosswalkTableName) {
  const crosswalk = dynamodb.Table.fromTableName(
    boundaryStack,
    'CrosswalkTable',
    crosswalkTableName,
  );
  crosswalk.grantReadWriteData(fn);
  fn.addEnvironment('CROSSWALK_TABLE', crosswalkTableName);
}
if (runsTableName) {
  const runs = dynamodb.Table.fromTableName(
    boundaryStack,
    'BoundaryRunsTable',
    runsTableName,
  );
  runs.grantReadWriteData(fn);
  fn.addEnvironment('RUNS_TABLE', runsTableName);
}
if (saltSecretArn) {
  const secret = secretsmanager.Secret.fromSecretCompleteArn(
    boundaryStack,
    'SaltSecret',
    saltSecretArn,
  );
  secret.grantRead(fn);
  fn.addEnvironment('LAYERLINE_SALT_SECRET_ARN', saltSecretArn);
}

// Read-model writes go straight to the Run table (see handler).
fn.addToRolePolicy(
  new iam.PolicyStatement({
    actions: ['dynamodb:PutItem'],
    resources: [
      `arn:aws:dynamodb:*:*:table/Run-*`,
    ],
  }),
);
