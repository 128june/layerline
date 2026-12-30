import { defineStorage } from '@aws-amplify/backend';

/**
 * Mart artifact storage (Amplify Gen 2, defineStorage -> S3).
 *
 * This bucket holds SERVING artifacts only: conformed/aggregate
 * exports a signed-in user chooses to publish from a run. It is
 * deliberately not the raw bucket and not the boundary mart
 * bucket — originals and crosswalk never enter Amplify-managed
 * storage, so no storage rule here can expose plaintext.
 *
 *   public/*                 anyone reads published mart exports;
 *                            signed-in users write them.
 *   private/{entity_id}/*    per-user drafts, owner only.
 */
export const storage = defineStorage({
  name: 'layerlineMartArtifacts',
  access: (allow) => ({
    'public/*': [
      allow.guest.to(['read']),
      allow.authenticated.to(['read', 'write']),
    ],
    'private/{entity_id}/*': [
      allow.entity('identity').to(['read', 'write', 'delete']),
    ],
  }),
});
