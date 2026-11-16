import type { notificationCopy } from '../../notifications/notification-copy';

export function remoteRuntimeFailureCopy(
  failure: { code: string; kind: string },
  copy: typeof notificationCopy.remoteWorkspace,
): {
  title: string;
  message: string;
} {
  if (failure.kind === 'runtime_validation') {
    return { title: copy.validationFailedTitle, message: copy.validationFailedMessage };
  }
  if (failure.code === 'remote_python_unavailable') {
    return { title: copy.pythonRequiredTitle, message: copy.pythonRequiredMessage };
  }
  if (failure.code === 'runtime_too_old_for_data') {
    return {
      title: copy.updateRequiredTitle,
      message: copy.updateRequiredMessage,
    };
  }
  if (failure.code === 'runtime_identity_mismatch') {
    return {
      title: copy.versionMismatchTitle,
      message: copy.versionMismatchMessage,
    };
  }
  if (failure.code === 'not_ready' || failure.code === 'runtime_readiness_unavailable') {
    return {
      title: copy.stillStartingTitle,
      message: copy.stillStartingMessage,
    };
  }
  if (failure.code.startsWith('migration_')) {
    return {
      title: copy.runtimeFailedTitle,
      message: copy.migrationFailedMessage,
    };
  }
  if (failure.kind === 'runtime_install') {
    return {
      title: copy.installFailedTitle,
      message: copy.installFailedMessage,
    };
  }
  if (failure.kind === 'runtime_authentication') {
    return {
      title: copy.authenticationFailedTitle,
      message: copy.authenticationFailedMessage,
    };
  }
  return {
    title: copy.runtimeFailedTitle,
    message: copy.runtimeFailedMessage,
  };
}
