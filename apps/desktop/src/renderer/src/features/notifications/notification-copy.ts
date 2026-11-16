import i18n from '@/lib/i18n';
import enNotifications from '../../../../../../../packages/localization/renderer/en/notifications.json';
import type { ConnectivityMessageKey } from '@/features/connectivity/connectivity-state';

function t(key: string, options?: Record<string, unknown>): string {
  if (i18n.isInitialized) return i18n.t(`notifications:${key}`, options);
  return interpolate(fallbackEnglish(key), options);
}

function fallbackEnglish(key: string): string {
  let current: unknown = enNotifications;
  for (const part of key.split('.')) {
    if (!current || typeof current !== 'object') return `notifications:${key}`;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === 'string' ? current : `notifications:${key}`;
}

function interpolate(template: string, options?: Record<string, unknown>): string {
  if (!options) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options[name] ?? ''));
}

export const notificationCopy = {
  common: {
    get clearAll() { return t('common.clear_all'); },
    get dismiss() { return t('common.dismiss'); },
    get dismissIssue() { return t('common.dismiss_issue'); },
    get retry() { return t('common.retry'); },
    get working() { return t('common.working'); },
    get operationFailed() { return t('common.operation_failed'); },
    get genericError() { return t('common.generic_error'); },
  },
  query: {
    refreshFailed: (message: string) => t('query.refresh_failed', { message }),
  },
  updates: {
    get checking() { return t('updates.checking'); },
    available: (version: string | null) => version
      ? t('updates.available_version', { version })
      : t('updates.available'),
    get downloadUpdate() { return t('updates.download_update'); },
    get downloadAndInstall() { return t('updates.download_update'); },
    downloading: (version: string | null) => version
      ? t('updates.downloading_version', { version })
      : t('updates.downloading'),
    get upToDate() { return t('updates.up_to_date'); },
    get ready() { return t('updates.ready'); },
    get restartToUpdate() { return t('updates.restart_to_update'); },
    get restartConfirmTitle() { return t('updates.restart_confirm_title'); },
    get restartConfirmMessage() { return t('updates.restart_confirm_message'); },
    get failed() { return t('updates.failed'); },
    get requiredTitle() { return t('updates.required_title'); },
    versionAvailable: (version: string | null) => version
      ? t('updates.version_available', { version })
      : t('updates.update_available'),
    get noUpdateAvailable() { return t('updates.no_update_available'); },
    get checkAgain() { return t('updates.check_again'); },
    get rollingOutHint() { return t('updates.rolling_out_hint'); },
    get noVersionAvailable() { return t('updates.no_version_available'); },
    get outOfDate() { return t('updates.out_of_date'); },
    get appUpdatedTitle() { return t('updates.app_updated_title'); },
    appUpdatedDescription: (version: string) => t('updates.app_updated_description', { version }),
  },
  network: {
    get disconnectedTitle() { return t('network.disconnected_title'); },
    get disconnectedMessage() { return t('network.disconnected_message'); },
    title: (stage: ConnectivityMessageKey) => t(`network.${stage}_title`),
    message: (stage: ConnectivityMessageKey) => t(`network.${stage}_message`),
    get waiting() { return t('network.waiting'); },
    get checkingMessage() { return t('network.checking_message'); },
    get checkingAction() { return t('network.checking_action'); },
    get stillUnavailable() { return t('network.still_unavailable'); },
    get checkFailed() { return t('network.check_failed'); },
    get restoredTitle() { return t('network.restored_title'); },
    get restoredMessage() { return t('network.restored_message'); },
  },
  runtime: {
    get errorTitle() { return t('runtime.error_title'); },
    get issueTitle() { return t('runtime.issue_title'); },
    get restartRuntime() { return t('runtime.restart_runtime'); },
    get restartRuntimeTitle() { return t('runtime.restart_runtime_title'); },
    get copyDiagnostics() { return t('runtime.copy_diagnostics'); },
    get rebuildConfirmTitle() { return t('runtime.rebuild_confirm_title'); },
    get rebuildConfirmMessage() { return t('runtime.rebuild_confirm_message'); },
    get rebuildConfirmLabel() { return t('runtime.rebuild_confirm_label'); },
    get rebuildCancelLabel() { return t('runtime.rebuild_cancel_label'); },
    get requestIdPrefix() { return t('runtime.request_id_prefix'); },
    get connectionFailedTitle() { return t('runtime.connection_failed_title'); },
    get connectionFailedMessage() { return t('runtime.connection_failed_message'); },
    get chatRuntimeErrorTitle() { return t('runtime.chat_runtime_error_title'); },
    toolServerFailedTitle: (server: string | null) => server
      ? t('runtime.tool_server_failed_named', { server })
      : t('runtime.tool_server_failed'),
    get toolServerErrorMessage() { return t('runtime.tool_server_error_message'); },
    get interfaceErrorTitle() { return t('runtime.interface_error_title'); },
    get interfaceErrorMessage() { return t('runtime.interface_error_message'); },
    get unexpectedInterfaceFailureTitle() { return t('runtime.unexpected_interface_failure_title'); },
    get unhandledPromiseRejection() { return t('runtime.unhandled_promise_rejection'); },
  },
  remoteWorkspace: {
    get preparingTitle() { return t('remote_workspace.preparing_title'); },
    get openingChatTitle() { return t('remote_workspace.opening_chat_title'); },
    get reconnectingTitle() { return t('remote_workspace.reconnecting_title'); },
    get contacting() { return t('remote_workspace.stage_contacting'); },
    get checking() { return t('remote_workspace.stage_checking'); },
    get downloading() { return t('remote_workspace.stage_downloading'); },
    get copying() { return t('remote_workspace.stage_copying'); },
    get installing() { return t('remote_workspace.stage_installing'); },
    get authenticating() { return t('remote_workspace.stage_authenticating'); },
    get starting() { return t('remote_workspace.stage_starting'); },
    get opening() { return t('remote_workspace.stage_opening'); },
    attempt: (attempt: number, total: number) => t('remote_workspace.attempt', { attempt, total }),
    get disconnectedTitle() { return t('remote_workspace.disconnected_title'); },
    get newChatDisconnectedMessage() { return t('remote_workspace.new_chat_disconnected_message'); },
    get disconnectedMessage() { return t('remote_workspace.disconnected_message'); },
    get reconnectFailed() { return t('remote_workspace.reconnect_failed'); },
    get reconnect() { return t('remote_workspace.reconnect'); },
    get runtimeFailedTitle() { return t('remote_workspace.runtime_failed_title'); },
    get runtimeFailedMessage() { return t('remote_workspace.runtime_failed_message'); },
    get validationFailedTitle() { return t('remote_workspace.validation_failed_title'); },
    get validationFailedMessage() { return t('remote_workspace.validation_failed_message'); },
    get migrationFailedMessage() { return t('remote_workspace.migration_failed_message'); },
    get updateRequiredTitle() { return t('remote_workspace.update_required_title'); },
    get updateRequiredMessage() { return t('remote_workspace.update_required_message'); },
    get versionMismatchTitle() { return t('remote_workspace.version_mismatch_title'); },
    get versionMismatchMessage() { return t('remote_workspace.version_mismatch_message'); },
    get stillStartingTitle() { return t('remote_workspace.still_starting_title'); },
    get stillStartingMessage() { return t('remote_workspace.still_starting_message'); },
    get installFailedTitle() { return t('remote_workspace.install_failed_title'); },
    get pythonRequiredTitle() { return t('remote_workspace.python_required_title'); },
    get pythonRequiredMessage() { return t('remote_workspace.python_required_message'); },
    get installFailedMessage() { return t('remote_workspace.install_failed_message'); },
    get authenticationFailedTitle() { return t('remote_workspace.authentication_failed_title'); },
    get authenticationFailedMessage() { return t('remote_workspace.authentication_failed_message'); },
    get retry() { return t('remote_workspace.retry'); },
    get openConnectionLog() { return t('remote_workspace.open_connection_log'); },
    get copyDetails() { return t('remote_workspace.copy_details'); },
    get detailsCopied() { return t('remote_workspace.details_copied'); },
  },
  git: {
    get working() { return t('git.working'); },
    get actionInProgress() { return t('git.action_in_progress'); },
    get commit() { return t('git.commit'); },
    get syncBranch() { return t('git.sync_branch'); },
    get pullFirst() { return t('git.pull_first'); },
    get notRepository() { return t('git.not_repository'); },
    get checkoutBranchFirst() { return t('git.checkout_branch_first'); },
    get branchDiverged() { return t('git.branch_diverged'); },
    get branchBehind() { return t('git.branch_behind'); },
    get noChanges() { return t('git.no_changes'); },
    actionCompleted: (label: string) => t('git.action_completed', { label }),
    switchedBranch: (branch: string) => t('git.switched_branch', { branch }),
    checkoutFailed: (branch: string) => t('git.checkout_failed', { branch }),
  },
  files: {
    get noSupportedEditor() { return t('files.no_supported_editor'); },
    get couldNotOpenEditor() { return t('files.could_not_open_editor'); },
    get revealLocalOnly() { return t('files.reveal_local_only'); },
    get couldNotRevealPath() { return t('files.could_not_reveal_path'); },
  },
} as const;
