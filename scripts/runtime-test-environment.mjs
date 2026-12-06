import { join } from 'node:path';

/** Keep native tool discovery while removing inherited runtime identities/stores. */
export function isolatedRuntimeTestEnvironment(root, inherited = process.env) {
  const env = Object.fromEntries(Object.entries(inherited).filter(([key]) =>
    !/^(CAIRNLY_|PYAPP|RUNTIME_)/i.test(key)
    && !/^(DB_PATH|AUTH_PATH|LOCK_PATH|SCOPE_USER_ID|CLI_USER_ID|CLI_USER_EMAIL|UV_PROJECT_ENVIRONMENT|PYTHONPATH)$/i.test(key)));
  // FileTreeStore's per-loop native AIO contexts exhaust a shared Linux CI quota.
  // The thread backend exercises the same async file API without host-global slots.
  return { ...env, LOAD_INFRA_ENV: '0', CAIO_IMPL: 'thread',
    CAIRNLY_HOME: join(root, 'home'), CAIRNLY_RUNTIME_HOME: join(root, 'runtime'),
    CAIRNLY_DATA_DIR: join(root, 'data'), CAIRNLY_LOG_DIR: join(root, 'logs') };
}
