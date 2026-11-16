/** Shared production vs source-dev runtime URL defaults for desktop tooling. */

// No hosted deployment is assumed. Defaults point at the local dev stack
// (api-gateway :8000, registry :8001, web client :3000); a deployment sets its
// own URLs, baked into packaged builds, through the environment:
//   ZOD_API_GATEWAY_URL, ZOD_REGISTRY_URL, ZOD_WEB_CLIENT_URL       (prod)
//   ZOD_DEV_API_GATEWAY_URL, ZOD_DEV_REGISTRY_URL, ZOD_DEV_WEB_CLIENT_URL (dev)
const LOCAL_RUNTIME_URLS = {
  gateway: 'http://localhost:8000',
  registry: 'http://localhost:8001',
  webClient: 'http://localhost:3000',
};

function configuredUrls(env, prefix) {
  return {
    gateway: env[`${prefix}API_GATEWAY_URL`] || LOCAL_RUNTIME_URLS.gateway,
    registry: env[`${prefix}REGISTRY_URL`] || LOCAL_RUNTIME_URLS.registry,
    webClient: env[`${prefix}WEB_CLIENT_URL`] || LOCAL_RUNTIME_URLS.webClient,
  };
}

const PROD_RUNTIME_URLS = configuredUrls(process.env, 'ZOD_');
const DEV_RUNTIME_URLS = configuredUrls(process.env, 'ZOD_DEV_');

function isNonProdReleaseVariant(env = process.env) {
  const variant = String(env.ZOD_VARIANT || '').trim().toLowerCase();
  if (variant === 'beta' || variant === 'nightly' || variant === 'dev') return true;
  const channel = String(
    env.RELEASE_CHANNEL || env.ELECTRON_UPDATE_CHANNEL || env.CHANNEL || '',
  ).trim().toLowerCase();
  return channel === 'beta' || channel === 'nightly';
}

function runtimeUrlsForEnv(env = process.env) {
  const variant = String(env.ZOD_VARIANT || '').trim().toLowerCase();
  return configuredUrls(env, variant === 'dev' ? 'ZOD_DEV_' : 'ZOD_');
}

function defaultRuntimeApiGatewayUrl(env = process.env) {
  return runtimeUrlsForEnv(env).gateway;
}

function defaultRuntimeRegistryUrl(env = process.env) {
  return runtimeUrlsForEnv(env).registry;
}

function defaultWebClientUrl(env = process.env) {
  return runtimeUrlsForEnv(env).webClient;
}

module.exports = {
  LOCAL_RUNTIME_URLS,
  PROD_RUNTIME_URLS,
  DEV_RUNTIME_URLS,
  isNonProdReleaseVariant,
  runtimeUrlsForEnv,
  defaultRuntimeApiGatewayUrl,
  defaultRuntimeRegistryUrl,
  defaultWebClientUrl,
};
