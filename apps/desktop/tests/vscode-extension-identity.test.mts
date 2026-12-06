import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BETA_VSCODE_EXTENSION_PACKAGE,
  STABLE_VSCODE_EXTENSION_PACKAGE,
  normalizeGitLabPackageHost,
  vscodeExtensionGitLabPackageUrl,
  vscodeExtensionIdForPackageName,
  vscodeExtensionLabelForPackageName,
  vscodeExtensionListIncludes,
  vscodeExtensionPackageNameForVariant,
  vscodeExtensionVersionFromListOutput,
  vscodeExtensionVsixFilename,
} from '../src/main/services/onboarding/services/extensions/vscode-extension-identity.ts';

test('stable VS Code extension identity uses the stable package', () => {
  const packageName = vscodeExtensionPackageNameForVariant('prod');

  assert.equal(packageName, STABLE_VSCODE_EXTENSION_PACKAGE);
  assert.equal(vscodeExtensionIdForPackageName(packageName), 'cairnly.cairnly-vscode-extension');
  assert.equal(vscodeExtensionLabelForPackageName(packageName), 'VS Code Extension');
  assert.equal(vscodeExtensionVsixFilename(packageName, '26.515.0'), 'cairnly-vscode-extension-26.515.0.vsix');
});

test('beta VS Code extension identity uses the beta package', () => {
  const packageName = vscodeExtensionPackageNameForVariant('beta');

  assert.equal(packageName, BETA_VSCODE_EXTENSION_PACKAGE);
  assert.equal(vscodeExtensionIdForPackageName(packageName), 'cairnly.cairnly-vscode-extension-beta');
  assert.equal(vscodeExtensionLabelForPackageName(packageName), 'VS Code Extension Beta');
  assert.equal(
    vscodeExtensionVsixFilename(packageName, '26.515.0-beta.1'),
    'cairnly-vscode-extension-beta-26.515.0-beta.1.vsix',
  );
});

test('stable VS Code extension identity ignores beta package override', () => {
  assert.equal(
    vscodeExtensionPackageNameForVariant('prod', ' cairnly-vscode-extension-beta '),
    STABLE_VSCODE_EXTENSION_PACKAGE,
  );
});

test('beta release version uses the beta VS Code package even in dev variant', () => {
  assert.equal(
    vscodeExtensionPackageNameForVariant('dev', 'cairnly-vscode-extension', '26.605.0-beta.1', 'latest'),
    BETA_VSCODE_EXTENSION_PACKAGE,
  );
  assert.equal(
    vscodeExtensionPackageNameForVariant('prod', 'cairnly-vscode-extension', '26.605.0b1', 'latest'),
    BETA_VSCODE_EXTENSION_PACKAGE,
  );
  assert.equal(
    vscodeExtensionPackageNameForVariant('dev', null, '26.605.0-beta.1', 'latest'),
    BETA_VSCODE_EXTENSION_PACKAGE,
  );
  assert.equal(
    vscodeExtensionPackageNameForVariant('prod', null, '26.605.0', 'beta'),
    BETA_VSCODE_EXTENSION_PACKAGE,
  );
});

test('VS Code extension GitLab package URL matches release publish path', () => {
  assert.equal(normalizeGitLabPackageHost('https://gitlab.example.test/'), 'gitlab.example.test');
  assert.equal(
    vscodeExtensionGitLabPackageUrl({
      host: 'gitlab.example.test',
      projectId: 'group/cairnly',
      packageName: BETA_VSCODE_EXTENSION_PACKAGE,
      version: '26.605.0-beta.1',
      filename: 'cairnly-vscode-extension-beta-26.605.0-beta.1.vsix',
    }),
    'https://gitlab.example.test/api/v4/projects/group%2Fcairnly/packages/generic/cairnly-vscode-extension-beta/26.605.0-beta.1/cairnly-vscode-extension-beta-26.605.0-beta.1.vsix',
  );
});

test('VS Code extension list parsing reads installed extension versions', () => {
  const output = [
    'other.publisher@1.0.0',
    'cairnly.cairnly-vscode-extension-beta@26.605.0-beta.1',
    'cairnly.cairnly-vscode-extension@26.515.0',
  ].join('\n');

  assert.equal(
    vscodeExtensionVersionFromListOutput(output, 'cairnly.cairnly-vscode-extension-beta'),
    '26.605.0-beta.1',
  );
  assert.equal(vscodeExtensionListIncludes(output, 'CAIRNLY.CAIRNLY-VSCODE-EXTENSION'), true);
  assert.equal(vscodeExtensionVersionFromListOutput(output, 'missing.extension'), null);
});
