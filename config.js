/* Layerline front-end configuration.
 *
 * Loaded before engine.js/app.js (see index.html). Fill in the endpoints
 * after deploying the Lambdas in backend/ (see backend/README.md), then
 * redeploy the static site. Leave a value empty to disable that path:
 *
 * - fetchProxyEndpoint: POST {url} -> {contentType, body, truncated, ...}
 *   (backend/fetch-proxy). When empty, the ingestion panel falls back to a
 *   direct browser fetch, which cross-origin sites usually block via CORS.
 * - pseudonymizeEndpoint: POST {rows, date} -> {conformed, rejects, ...}
 *   (backend/pseudonymize). Reserved for now: the demo pipeline still runs
 *   in the browser via engine.js; nothing calls this endpoint yet.
 *
 * These are public URLs, not secrets. Never put API keys or tokens here.
 */
window.LAYERLINE_CONFIG = {
  fetchProxyEndpoint: '',
  pseudonymizeEndpoint: ''
};
