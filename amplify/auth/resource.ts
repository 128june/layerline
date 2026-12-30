import { defineAuth } from '@aws-amplify/backend';

/**
 * Layerline identity (Amplify Gen 2, defineAuth -> Amazon Cognito).
 *
 * Email + password sign-in. This is the gate the public demo lacked:
 * writes that cross the pseudonymization boundary (the ingestRun
 * mutation) require a signed-in user, while the sample/USGS browser
 * demo and the public run-history read stay open.
 *
 * Guest (unauthenticated) identities stay enabled on purpose: the
 * Run model grants guests read-only access to run metadata (no
 * plaintext, no raw rows), which is what the Step 3 history shows
 * to anonymous judges. Guests get no write path anywhere.
 */
export const auth = defineAuth({
  loginWith: {
    email: true,
  },
});
