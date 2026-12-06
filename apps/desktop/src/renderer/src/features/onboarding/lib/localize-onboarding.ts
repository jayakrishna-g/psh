import type {
  OnboardingAction,
  OnboardingItem,
  OnboardingItemId,
  OnboardingStep,
  OnboardingStepId,
} from '@/lib/rpc';

export type OnboardingTranslate = (key: string, options?: Record<string, unknown>) => string;

type CopyKeys = {
  label: string;
  description: string;
};

const STEP_COPY: Partial<Record<OnboardingStepId, CopyKeys>> = {
  runtime: { label: 'step_runtime_label', description: 'step_runtime_desc' },
  login: { label: 'step_login_label', description: 'step_login_desc' },
};

const ITEM_COPY: Partial<Record<OnboardingItemId, CopyKeys>> = {
  'runtime-ready': { label: 'item_runtime_label', description: 'item_runtime_desc' },
  'account-login': { label: 'item_account_label', description: 'item_account_desc' },
};

const EXACT_MESSAGES: Record<string, string> = {
  'Preview mode does not run setup actions.': 'message_preview_no_actions',
  'Preview mode does not change onboarding progress.': 'message_preview_no_progress',
  'We need the runtime running before we can finish up.': 'message_runtime_required',
  "Something went wrong \u2014 we couldn't finish setup.": 'message_finish_failed',
  'Done.': 'message_done',
  'Action failed.': 'message_action_failed',
  'Status check failed.': 'message_status_check_failed',
  'Login status refreshed.': 'message_login_refreshed',
  'Already signed in.': 'message_already_signed_in',
  'Sign in using the button below.': 'message_sign_in_below',
  'Already connected to Cairnly Cloud.': 'message_already_connected',
  'Connect to Cairnly Cloud using the button below.': 'message_connect_below',
  'Connect to Cairnly Cloud, or skip and connect later in Settings.': 'item_account_desc',
  'Cairnly Cloud is not available in this build.': 'cloud_not_available',
  'Could not reach the authentication server. Check your network connection and try again.': 'message_auth_server_unreachable',
  'Runtime status refreshed.': 'message_runtime_refreshed',
  'Runtime setup did not complete.': 'message_runtime_setup_incomplete',
  'Runtime is ready.': 'message_runtime_ready',
  'Something went wrong while setting up the runtime.': 'message_runtime_setup_failed',
  "We're ready \u2014 let's get you signed in.": 'message_ready_to_sign_in',
  "We're still getting the runtime ready. Hang tight.": 'message_runtime_getting_ready',
  "You're all set \u2014 the runtime is running.": 'message_runtime_running',
  "We're getting the runtime ready for you.": 'message_runtime_preparing',
  'Nothing to clean.': 'message_nothing_to_clean',
  'Found setup files from an earlier run.': 'message_stale_setup_files',
  'Clean \u2014 no stale files.': 'message_clean_no_stale',
  "We'll clean up the stale files automatically.": 'message_cleanup_stale_files',
  'Reinstall cairnly-desktop or contact your administrator.': 'message_reinstall_desktop',
  'CLI install is unavailable.': 'message_cli_install_unavailable',
  'Node.js is required to install the Cairnly CLI.': 'message_node_required_cli',
  'npm is required to install the Cairnly CLI.': 'message_npm_required_cli',
  'VS Code was not found.': 'message_vs_code_not_found',
  'VS Code is installed, but the code CLI is not available.': 'message_vs_code_cli_missing',
  'Homebrew or winget is required.': 'message_gitlab_installer_required',
  'Homebrew or winget is required to install the GitLab CLI.': 'message_gitlab_installer_required_detail',
  'GitLab CLI is installed.': 'message_gitlab_installed',
  'GitLab CLI is authenticated.': 'message_gitlab_authenticated',
  'Run GitLab login in the terminal, then check status.': 'message_gitlab_login_prompt',
  'Install the GitLab CLI before logging in.': 'message_gitlab_install_first',
  'Run the GitLab login command in the terminal, then check status.': 'message_gitlab_login_command',
};

const ACTION_LABELS: Record<string, string> = {
  Check: 'check',
  'Check status': 'check_status',
  Install: 'install',
  Installed: 'installed',
  'Re-install': 're_install',
  Update: 'update',
  Login: 'login',
  'Signed in': 'signed_in',
  'Sign in': 'sign_in',
  Connect: 'connect',
  Connected: 'connected',
};

export function onboardingStepLabel(step: OnboardingStep, t: OnboardingTranslate): string {
  const copy = STEP_COPY[step.id];
  return copy ? t(copy.label) : step.label;
}

export function onboardingStepDescription(step: OnboardingStep, t: OnboardingTranslate): string {
  const copy = STEP_COPY[step.id];
  return copy ? t(copy.description) : step.description;
}

export function onboardingItemLabel(item: OnboardingItem, t: OnboardingTranslate): string {
  const copy = ITEM_COPY[item.id];
  return copy ? t(copy.label) : localizeKnownName(item.label, t);
}

export function onboardingItemDescription(item: OnboardingItem, t: OnboardingTranslate): string {
  const copy = ITEM_COPY[item.id];
  return copy ? t(copy.description) : item.description;
}

export function onboardingActionLabel(action: OnboardingAction, t: OnboardingTranslate): string {
  const key = ACTION_LABELS[action.label];
  return key ? t(key) : action.label;
}

export function onboardingActionReason(action: OnboardingAction, t: OnboardingTranslate): string | undefined {
  return localizeOnboardingMessage(action.reason, t) ?? action.reason ?? undefined;
}

export function localizeKnownName(name: string, t: OnboardingTranslate): string {
  if (name === 'Cairnly CLI') return t('item_cairnly_cli_label');
  if (name === 'GitLab CLI') return t('item_gitlab_cli_label');
  if (name === 'VS Code extension') return t('item_vscode_extension_label');
  return name;
}

export function localizeOnboardingMessage(
  message: string | null | undefined,
  t: OnboardingTranslate,
): string | null {
  if (!message) return null;
  const trimmed = message.trim();
  const exact = EXACT_MESSAGES[trimmed];
  if (exact) return t(exact);

  const signedIn = /^You're signed in as (.+)\.$/.exec(trimmed);
  if (signedIn) return t('message_signed_in_as', { name: signedIn[1] });

  const connected = /^You're connected to Cairnly Cloud as (.+)\.$/.exec(trimmed);
  if (connected) return t('message_connected_as', { name: connected[1] });

  const cliRefreshed = /^(Cairnly CLI|VS Code extension|GitLab CLI) status refreshed\.$/.exec(trimmed);
  if (cliRefreshed) return t('message_cli_status_refreshed', { name: localizeKnownName(cliRefreshed[1], t) });

  const loginRefreshed = /^(GitLab) login status refreshed\.$/.exec(trimmed);
  if (loginRefreshed) return t('message_login_status_refreshed', { name: loginRefreshed[1] });

  const unsupportedNamed = /^Unsupported (.+) action "(.+)"\.$/.exec(trimmed);
  if (unsupportedNamed) {
    return t('message_unsupported_named_action', {
      name: localizeKnownName(unsupportedNamed[1], t),
      action: unsupportedNamed[2],
    });
  }

  const unsupported = /^Unsupported action "(.+)"\.$/.exec(trimmed);
  if (unsupported) return t('message_unsupported_action', { action: unsupported[1] });

  const unknownItem = /^Unknown onboarding item "(.+)"\.$/.exec(trimmed);
  if (unknownItem) return t('message_unknown_item', { id: unknownItem[1] });

  const noActions = /^(.+) does not support actions\.$/.exec(trimmed);
  if (noActions) return t('message_item_no_actions', { label: localizeKnownName(noActions[1], t) });

  const cannotComplete = /^Onboarding cannot complete until required items are ready: (.+)$/.exec(trimmed);
  if (cannotComplete) return t('message_cannot_complete', { items: cannotComplete[1] });

  if (trimmed.startsWith('Some installs failed:')) {
    return `${t('message_some_installs_failed')}${trimmed.slice('Some installs failed:'.length)}`;
  }

  const failedClean = /^Failed to clean stale directory: (.+)$/.exec(trimmed);
  if (failedClean) return t('message_failed_clean_stale', { reason: failedClean[1] });

  const managedInstalled = /^Managed (.+) (v?[^ ]+) is installed\.$/.exec(trimmed);
  if (managedInstalled) {
    return t('message_managed_installed', {
      name: localizeKnownName(managedInstalled[1], t),
      version: managedInstalled[2],
    });
  }

  const managedMismatch = /^Managed (.+) (v?[^ ]+) is installed but (v?[^ ]+) is required\.$/.exec(trimmed);
  if (managedMismatch) {
    return t('message_managed_mismatch', {
      name: localizeKnownName(managedMismatch[1], t),
      version: managedMismatch[2],
      required: managedMismatch[3],
    });
  }

  const upgrade = /^We'll upgrade (.+) to (v?[^ ]+) automatically\.$/.exec(trimmed);
  if (upgrade) {
    return t('message_upgrade_automatically', {
      name: localizeKnownName(upgrade[1], t),
      version: upgrade[2],
    });
  }

  const download = /^We'll download (.+) (v?[^ ]+) from the internal artifact repository\.$/.exec(trimmed);
  if (download) {
    return t('message_download_artifact', {
      name: localizeKnownName(download[1], t),
      version: download[2],
    });
  }

  const installRuntime = /^We'll install the runtime (.+) via uv\.$/.exec(trimmed);
  if (installRuntime) return t('message_install_runtime_via_uv', { version: installRuntime[1] });

  const usingAttached = /^Using attached runtime at (.+)\.$/.exec(trimmed);
  if (usingAttached) return t('message_using_attached_runtime', { url: usingAttached[1] });

  const attachedNoInstall = /^Using attached runtime at (.+); no local runtime install required\.$/.exec(trimmed);
  if (attachedNoInstall) return t('message_attached_runtime_no_install', { url: attachedNoInstall[1] });

  const missingUv = /^Cannot install runtime: uv missing at (.+)\. Install uv first\.$/.exec(trimmed);
  if (missingUv) return t('message_missing_uv_for_runtime', { path: missingUv[1] });

  const missingPython = /^Cannot install runtime: python3 missing at (.+)\. Install Python first\.$/.exec(trimmed);
  if (missingPython) return t('message_missing_python_for_runtime', { path: missingPython[1] });

  const aggregateMissing = /^(.+) installed but lib\/ aggregator did not pick up the binary\.$/.exec(trimmed);
  if (aggregateMissing) {
    return t('message_aggregator_missing', { name: localizeKnownName(aggregateMissing[1], t) });
  }

  const installed = /^(.+) (v?[^ ]+) installed\.$/.exec(trimmed);
  if (installed) {
    return t('message_installed', {
      name: localizeKnownName(installed[1], t),
      version: installed[2],
    });
  }

  const cannotAutoInstall = /^(.+) cannot be auto-installed\.$/.exec(trimmed);
  if (cannotAutoInstall) {
    return t('message_cannot_auto_install', { name: localizeKnownName(cannotAutoInstall[1], t) });
  }

  const extensionMismatch = /^(.+) ([^ ]+) does not match required ([^ ]+)\.$/.exec(trimmed);
  if (extensionMismatch) {
    return t('message_extension_version_mismatch', {
      name: localizeKnownName(extensionMismatch[1], t),
      version: extensionMismatch[2],
      requiredVersion: extensionMismatch[3],
    });
  }

  const notFoundPath = /^(.+) was not found on PATH\.$/.exec(trimmed);
  if (notFoundPath) {
    return t('message_extension_not_found_path', { name: localizeKnownName(notFoundPath[1], t) });
  }

  const available = /^(.+) is available\.$/.exec(trimmed);
  if (available) {
    return t('message_extension_available', { name: localizeKnownName(available[1], t) });
  }

  const extensionInstalled = /^(.+) is installed\.$/.exec(trimmed);
  if (extensionInstalled) {
    return t('message_extension_installed', { name: localizeKnownName(extensionInstalled[1], t) });
  }

  const notInstalled = /^(.+) is not installed\.$/.exec(trimmed);
  if (notInstalled) {
    return t('message_not_installed', { name: localizeKnownName(notInstalled[1], t) });
  }

  const installerExit = /^Installer exited with code ([^.]+)\.\n?([\s\S]*)$/.exec(trimmed);
  if (installerExit) {
    const suffix = installerExit[2]?.trim();
    const head = t('message_run_install_failed', { code: installerExit[1] });
    return suffix ? `${head}\n${suffix}` : head;
  }

  return null;
}
