import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { stageRuntimePyapp } from '../build-runtime-pyapp.mjs';

const generatedRoot = resolve(import.meta.dirname, '../../.generated/runtime-pyapp');

for (const sourceCase of [
  {
    name: 'downloads the pinned source from crates.io on a cold build',
    version: undefined,
    expectedUrl: 'https://crates.io/api/v1/crates/pyapp/0.29.0/download',
  },
  {
    name: 'downloads the selected source version from crates.io',
    version: '0.28.0',
    expectedUrl: 'https://crates.io/api/v1/crates/pyapp/0.28.0/download',
  },
  {
    name: 'honors an explicit source URL on a cold build',
    sourceUrl: 'https://artifacts.example.test/pyapp/custom.crate',
    expectedUrl: 'https://artifacts.example.test/pyapp/custom.crate',
  },
]) {
  test(`runtime PyApp ${sourceCase.name}`, async (t) => {
    // Source preparation renames from .generated; CI mounts /tmp separately.
    // Keep the fixture destination on the same filesystem as extraction.
    mkdirSync(generatedRoot, { recursive: true });
    const fixtureRoot = mkdtempSync(join(generatedRoot, 'test-source-download-'));
    t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
    const fixtureSource = join(fixtureRoot, 'pyapp-fixture');
    mkdirSync(join(fixtureSource, 'src'), { recursive: true });
    writeFileSync(join(fixtureSource, 'Cargo.toml'), '[package]\nname = "pyapp"\nversion = "0.0.0"\n');
    writeFileSync(join(fixtureSource, 'build.rs'), pyappBuildRsProjectPathFixture());
    writeFileSync(join(fixtureSource, 'src', 'distribution.rs'), pyappDistributionEmbeddedWheelFixture());
    const fixtureArchive = join(fixtureRoot, 'fixture.crate');
    execFileSync('tar', ['-czf', fixtureArchive, '-C', fixtureRoot, 'pyapp-fixture'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    const archive = readFileSync(fixtureArchive);
    let downloads = 0;
    t.mock.method(globalThis, 'fetch', async (url) => {
      assert.equal(url, sourceCase.expectedUrl);
      downloads += 1;
      return new Response(archive);
    });
    const downloadedArchive = join(fixtureRoot, 'downloaded.crate');
    const preparedSource = join(fixtureRoot, 'prepared-source');

    await stageRuntimePyapp({
      inputBinary: null,
      pyappSourceDir: null,
      pyappSourceArchive: downloadedArchive,
      pyappSourceUrl: sourceCase.sourceUrl || null,
      pyappVersion: sourceCase.version,
      defaultPyappSourceDir: preparedSource,
      outputDir: join(fixtureRoot, 'output'),
      platform: 'linux',
      arch: 'x64',
      runtimeVersion: '1.2.3b4',
      packageVersion: '1.2.3-beta.4',
      artifactBaseUrl: 'https://artifacts.example.test/ai-tools',
      offlineBundle: false,
      dryRun: true,
      skipPackageCopy: true,
      env: { VERSION: '1.2.3-beta.4' },
    });

    assert.equal(downloads, 1);
    assert.deepEqual(readFileSync(downloadedArchive), archive);
    assert.ok(existsSync(join(preparedSource, 'Cargo.toml')));
    assert.match(readFileSync(join(preparedSource, 'build.rs'), 'utf8'), /CAIRNLY_PROJECT_PATH_DEPENDENCY_FILE_PATCH/);
    assert.match(readFileSync(join(preparedSource, 'src', 'distribution.rs'), 'utf8'), /CAIRNLY_EMBEDDED_WHEEL_CONSTRAINT_PATCH/);
  });
}

function pyappDistributionEmbeddedWheelFixture() {
  return [
    'fn install_project() -> Result<()> {',
    '    if !app::embedded_project().is_empty() {',
    '        let dir = tempdir().with_context(|| "unable to create temporary directory")?;',
    '        let file_name = app::project_embed_file_name();',
    '        let temp_path = dir.path().join(&file_name);',
    '        let mut command = pip_install_command();',
    '        command.arg(apply_project_features(',
    '            temp_path.to_string_lossy().as_ref().to_string(),',
    '        ));',
    '        pip_install(command, String::from("Installing"))',
    '    } else {',
    '        unreachable!()',
    '    }',
    '}',
    '',
  ].join('\n');
}

function pyappBuildRsProjectPathFixture(extra = '') {
  return [
    'fn set_project() {',
    '    let local_path = env::var("PYAPP_PROJECT_PATH").unwrap_or_default();',
    '    if !local_path.is_empty() {',
    '        set_project_dependency_file("");',
    '        set_runtime_variable("PYAPP__PROJECT_EMBED_FILE_NAME", "fixture.whl");',
    '        return;',
    '    }',
    '}',
    extra,
    '',
  ].join('\n');
}
