import { Amplify } from 'aws-amplify';
import {
  confirmSignUp,
  fetchAuthSession,
  getCurrentUser,
  signIn,
  signOut,
  signUp,
} from 'aws-amplify/auth';
import { generateClient } from 'aws-amplify/data';
import outputs from './outputs.json';
import type { Schema } from '../amplify/data/resource';

/**
 * Browser bridge to the Amplify Gen 2 backend, bundled by esbuild
 * into amplify-client.js (the rest of the site stays dependency-
 * free static files). Exposes window.LayerlineAmplify for app.js.
 *
 * outputs.json is generated at build time from amplify_outputs.json
 * (scripts/build-client.mjs). When the backend is not deployed yet
 * it is an empty object, `configured` is false, and app.js keeps
 * the current behavior: sample/USGS browser demo plus the legacy
 * demo endpoints. Nothing here is required for the demo to run.
 */

type Outputs = Record<string, unknown>;
const config = outputs as Outputs;
const configured = Boolean(
  (config as { auth?: unknown }).auth && (config as { data?: unknown }).data,
);

if (configured) {
  Amplify.configure(config as never);
}

const client = configured ? generateClient<Schema>() : null;

async function currentUser(): Promise<{ username: string } | null> {
  if (!configured) return null;
  try {
    const user = await getCurrentUser();
    return { username: user.username };
  } catch {
    return null;
  }
}

async function listRuns(limit = 20) {
  if (!client) throw new Error('Amplify backend is not configured');
  // Guest read is the default mode; signed-in users read as owner
  // so their own runs are included even if guest rules tighten.
  const user = await currentUser();
  const { data, errors } = await client.models.Run.list({
    limit,
    ...(user ? { authMode: 'userPool' as const } : {}),
  });
  if (errors?.length) throw new Error(errors[0].message);
  return [...data]
    .sort((a, b) =>
      String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')),
    )
    .map((r) => ({
      runId: r.runId,
      createdAt: r.createdAt,
      source: r.source,
      filename: r.filename,
      rawBytes: r.rawBytes,
      rawSha256: r.rawSha256,
      stats:
        typeof r.stats === 'string' ? JSON.parse(r.stats) : r.stats,
    }));
}

async function ingest(payload: Record<string, unknown>) {
  if (!client) throw new Error('Amplify backend is not configured');
  const user = await currentUser();
  if (!user) {
    throw new Error(
      'Sign in required: boundary writes are authenticated. ' +
        'The sample and USGS demo run in your browser without an account.',
    );
  }
  const { data, errors } = await client.mutations.ingestRun(
    { payload: JSON.stringify(payload) as never },
    { authMode: 'userPool' },
  );
  if (errors?.length) throw new Error(errors[0].message);
  return (typeof data === 'string' ? JSON.parse(data) : data) as {
    run: Record<string, unknown>;
  };
}

declare global {
  interface Window {
    LayerlineAmplify?: {
      configured: boolean;
      currentUser: typeof currentUser;
      signIn: (email: string, password: string) => Promise<unknown>;
      signUp: (email: string, password: string) => Promise<unknown>;
      confirmSignUp: (email: string, code: string) => Promise<unknown>;
      signOut: () => Promise<void>;
      listRuns: typeof listRuns;
      ingest: typeof ingest;
      fetchAuthSession: typeof fetchAuthSession;
    };
  }
}

window.LayerlineAmplify = {
  configured,
  currentUser,
  signIn: (email, password) => signIn({ username: email, password }),
  signUp: (email, password) =>
    signUp({ username: email, password, options: { userAttributes: { email } } }),
  confirmSignUp: (email, code) =>
    confirmSignUp({ username: email, confirmationCode: code }),
  signOut: () => signOut(),
  listRuns,
  ingest,
  fetchAuthSession,
};
