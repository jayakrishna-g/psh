import { existsSync } from 'node:fs';
import { join } from 'node:path';

import * as vscode from 'vscode';

import {
  runtimeBootstrapOptions,
  variant,
  type RuntimeBootstrapOptions,
} from 'cairnly-runtime-bindings/node';

type PathExists = (path: string) => boolean;

export function resolveRuntimeBootstrapOptions(
  extensionUri: vscode.Uri,
  extensionVersion = process.env.CAIRNLY_CLIENT_VERSION || '0.1.0',
  pathExists: PathExists = existsSync,
): RuntimeBootstrapOptions {
  const repoRuntimeDir = join(extensionUri.fsPath, '..', 'runtime');
  const moduleEntryPath = join(repoRuntimeDir, 'local_runtime', '__main__.py');
  const pyprojectPath = join(repoRuntimeDir, 'pyproject.toml');

  if (pathExists(moduleEntryPath) && pathExists(pyprojectPath)) {
    return {
      devSourceRun: true,
      repoRuntimeDir,
    };
  }

  return runtimeBootstrapOptions({
    clientName: 'vscode-extension',
    clientVersion: extensionVersion,
    requiredRuntimeVersion: process.env.CAIRNLY_REQUIRED_RUNTIME_VERSION || extensionVersion,
    variant,
    channel: variant.electronUpdateChannel,
  });
}
