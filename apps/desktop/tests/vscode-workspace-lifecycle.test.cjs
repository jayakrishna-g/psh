// The shared CI runner discovers Desktop tests; keep the cross-client
// workspace regressions in that gate as well as the VS Code package's tests.
require('tsx/cjs');
require('../../vscode-extension/tests/provider-workspace-lifecycle.test.ts');
