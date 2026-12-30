/* Layerline front-end configuration.
 *
 * Live site: https://layerline.amplify.app (Amplify Hosting,
 * ap-southeast-2). Loaded before engine.js/app.js (see index.html).
 * Fill in the endpoints after deploying the Lambdas in backend/
 * (see backend/README.md), then redeploy the static site. Leave a
 * value empty to disable that path:
 *
 * - fetchProxyEndpoint: POST {url} -> {contentType, body, truncated}
 *   (backend/fetch-proxy). When empty, the ingestion panel falls back
 *   to a direct browser fetch, which cross-origin sites usually
 *   block via CORS.
 * - apiEndpoint: ingest-mode storage API (backend/api,
 *   LAYERLINE_MODE=ingest). When set, running an ingested table also
 *   POSTs the untouched original + parse to /ingest, which stores
 *   the original byte-for-byte in the raw bucket and derives
 *   conformed/mart output server-side. When empty, everything stays
 *   in the browser (nothing is stored anywhere).
 * - serveApiEndpoint: serve-mode storage API (LAYERLINE_MODE=serve,
 *   read-only mart/runs, no raw access). Used by the Step 3 run
 *   history. Falls back to apiEndpoint when empty.
 * - pseudonymizeEndpoint: POST {rows, date} -> {conformed, rejects}
 *   (backend/pseudonymize). Reserved; the demo pipeline still runs
 *   in the browser via engine.js.
 *
 * These are public URLs, not secrets. Never put API keys or tokens here.
 */
window.LAYERLINE_CONFIG = {
  fetchProxyEndpoint: 'https://w4k33tizshadxu6ob6vspjmkyi0lzhbu.lambda-url.ap-southeast-2.on.aws/',
  apiEndpoint: 'https://zw5yrph4xtsdxk4kqrjj2or3240yxquv.lambda-url.ap-southeast-2.on.aws/',
  serveApiEndpoint: 'https://7rnc6cq2qlvcllyyaa3pomzece0tsgrm.lambda-url.ap-southeast-2.on.aws/',
  pseudonymizeEndpoint: 'https://h6tatdgjvjbfkhvtli5az267740gnybu.lambda-url.ap-southeast-2.on.aws/'
};
