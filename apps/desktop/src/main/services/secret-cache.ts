import type { DesktopStoreSchema } from '../config/store.js';
import type { SecretPayloadCache } from './secret-service.js';

type PublicSecretsCacheStore = {
  get(key: 'publicSecretsCache'): DesktopStoreSchema['publicSecretsCache'];
  set(key: 'publicSecretsCache', value: DesktopStoreSchema['publicSecretsCache']): void;
  delete(key: 'publicSecretsCache'): void;
};

export function createElectronStoreSecretPayloadCache(
  store: PublicSecretsCacheStore,
): SecretPayloadCache {
  return {
    get: () => store.get('publicSecretsCache'),
    set: (entry) => store.set('publicSecretsCache', entry),
    delete: () => store.delete('publicSecretsCache'),
  };
}
