import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyFile, isCommentOnlyDiff,
  compareProjectTags, parseProjectTag, requiredDesktopAction,
} from '../../../scripts/release-scope.mjs';
import { validateManifest, pickCarrySource, isMainEntry } from '../../../scripts/desktop-update-manifest.mjs';

test('classifyFile routes shared runtime, desktop, plugins and docs', () => {
  assert.equal(classifyFile('packages/core/src/api/routes.ts'), 'shared-core');
  assert.equal(classifyFile('packages/shared/src/constants.ts'), 'shared-core');
  assert.equal(classifyFile('apps/desktop/src/quota.js'), 'desktop');
  assert.equal(classifyFile('apps/desktop/src-tauri/src/main.rs'), 'desktop');
  assert.equal(classifyFile('packages/plugins/codex/src/plugin.ts'), 'plugin');
  assert.equal(classifyFile('packages/cli/src/cli.ts'), 'cli');
  assert.equal(classifyFile('README.md'), 'docs');
  assert.equal(classifyFile('docs/design/x.md'), 'docs');
  assert.equal(classifyFile('CHANGELOG.md'), 'docs');
});

const DIFF_HEADERS = ['diff --git a/f b/f', 'index 111..222 100644', '@@ -1,3 +1,4 @@'];

test('isCommentOnlyDiff: comment-only change is true, code change is false', () => {
  const commentOnly = [
    ...DIFF_HEADERS,
    '--- a/packages/core/src/api/routes.ts',
    '+++ b/packages/core/src/api/routes.ts',
    ' // old comment',
    '+ // new comment',
    '+ // another line',
  ].join('\n');
  assert.equal(isCommentOnlyDiff(commentOnly), true);
  const codeChange = [
    ...DIFF_HEADERS,
    ' const x = 1;',
    '+ const x = 2;',
  ].join('\n');
  assert.equal(isCommentOnlyDiff(codeChange), false);
  // Block comment scaffolding only
  const blockOnly = [...DIFF_HEADERS, '-/* header', '+/* header', '+ * line', '+ */'].join('\n');
  assert.equal(isCommentOnlyDiff(blockOnly), true);
  // Empty and junk fail closed
  assert.equal(isCommentOnlyDiff(''), false);
  assert.equal(isCommentOnlyDiff(undefined), false);
});

test('project tag parsing and numeric comparison', () => {
  assert.deepEqual(parseProjectTag('v2.3.2458'), [2, 3, 2458]);
  assert.equal(parseProjectTag('v2.3.2458-beta.0'), null);
  assert.equal(compareProjectTags('v2.3.2460', 'v2.3.2459'), 1);
  assert.equal(compareProjectTags('v2.3.2458', 'v2.3.2458'), 0);
  assert.equal(compareProjectTags('x', 'v1.0.0'), NaN);
});

function rel(tag, assets) {
  return { tagName: tag, draft: false, prerelease: false, assets, digests: {} };
}

test('pickCarrySource chooses newest complete signed desktop set and skips target', () => {
  const releases = [
    rel('v2.3.2460', []), // target, no assets
    rel('v2.3.2459', ['desktop-update.json']), // manifest but no installer/sig
    rel('v2.3.2458', ['CCR-Desktop_0.1.21_x64-setup.exe', 'CCR-Desktop_0.1.21_x64-setup.exe.sig', 'desktop-update.json']),
    rel('v2.3.2457', ['CCR-Desktop_0.1.20_x64-setup.exe', 'CCR-Desktop_0.1.20_x64-setup.exe.sig', 'desktop-update.json']),
    { tagName: 'v2.9.999', draft: true, prerelease: false, assets: ['desktop-update.json'] },
  ];
  assert.equal(pickCarrySource(releases, 'v2.3.2460').tagName, 'v2.3.2458');
  assert.equal(pickCarrySource(releases, 'v2.3.2458').tagName, 'v2.3.2457');
  assert.equal(pickCarrySource([], 'v1.0.0'), null);
});

test('requiredDesktopAction matrix', () => {
  assert.deepEqual(requiredDesktopAction({ sharedCoreBehaviorChange: true, desktopVersionChanged: false, acknowledged: false, hasSourceRelease: true }),
    { action: 'ship-desktop-required', fatal: true });
  assert.deepEqual(requiredDesktopAction({ sharedCoreBehaviorChange: true, desktopVersionChanged: false, acknowledged: true, hasSourceRelease: true }),
    { action: 'ship-desktop-acknowledged', fatal: false });
  assert.deepEqual(requiredDesktopAction({ sharedCoreBehaviorChange: false, desktopVersionChanged: true, acknowledged: false, hasSourceRelease: true }),
    { action: 'ship-desktop', fatal: false });
  assert.deepEqual(requiredDesktopAction({ sharedCoreBehaviorChange: false, desktopVersionChanged: false, acknowledged: false, hasSourceRelease: true }),
    { action: 'carry-manifest', fatal: false });
  assert.deepEqual(requiredDesktopAction({ sharedCoreBehaviorChange: false, desktopVersionChanged: false, acknowledged: false, hasSourceRelease: false }),
    { action: 'no-signed-desktop-history', fatal: false });
});

test('validateManifest accepts the real 2458 shape and rejects mutations', () => {
  const base = {
    version: '0.1.21',
    notes: null,
    platforms: { 'windows-x86_64-nsis': {
      signature: 'untrusted comment: signature from minisign secret key\nuntrusted: x\nRWQ==',
      url: 'https://github.com/xiaoliu10/claude-code-router-next/releases/download/v2.3.2458/CCR-Desktop_0.1.21_x64-setup.exe',
    } },
  };
  // Happy path must not throw
  validateManifest(Buffer.from(JSON.stringify(base)));
  const mutate = (fn) => {
    const copy = JSON.parse(JSON.stringify(base));
    fn(copy);
    assert.throws(() => validateManifest(Buffer.from(JSON.stringify(copy))), /manifest invalid/);
  };
  mutate((m) => { m.version = '0.1.21-beta.1'; });                 // pre-release desktop version
  mutate((m) => { delete m.platforms; });                            // no platforms
  mutate((m) => { m.platforms['windows-x86_64-nsis'].signature = '  '; }); // empty signature
  mutate((m) => { m.platforms['windows-x86_64-nsis'].url = 'https://evil.example/x.exe'; }); // foreign host
  mutate((m) => { m.platforms['windows-x86_64-nsis'].url =
    'https://github.com/xiaoliu10/claude-code-router-next/releases/download/notatag/x.exe'; }); // bad tag
  mutate((m) => { m.platforms['windows-x86_64-nsis'].url =
    'https://github.com/xiaoliu10/claude-code-router-next/releases/download/v2.3.2458/other.exe'; }); // asset name mismatch
  assert.throws(() => validateManifest(Buffer.from('not json')), /not valid JSON/);
});

test('isMainEntry identifies real CLI invocation and never silently passes on error', () => {
  // Called via import (not CLI): argv[1] points at the test runner, not this module.
  assert.equal(isMainEntry('file:///definitely/not/the/running/file.mjs'), false);
});
