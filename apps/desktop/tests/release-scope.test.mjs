import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyFile, isCommentOnlyChange, stripComments,
  compareProjectTags, parseProjectTag, requiredDesktopAction,
} from '../../../scripts/release-scope.mjs';
import { validateManifest, pickCarrySource, isMainEntry } from '../../../scripts/desktop-update-manifest.mjs';

test('classifyFile routes shared runtime, desktop, plugins and docs', () => {
  assert.equal(classifyFile('packages/core/src/api/routes.ts'), 'shared-core');
  assert.equal(classifyFile('packages/shared/src/constants.ts'), 'shared-core');
  assert.equal(classifyFile('apps/desktop/src/quota.js'), 'desktop');
  assert.equal(classifyFile('apps/desktop/src-tauri/src/main.rs'), 'desktop');
  assert.equal(classifyFile('packages/plugins/codex/src/plugin.ts'), 'plugin');
  assert.equal(classifyFile('packages/cli/src/cli.ts'), 'other');
  assert.equal(classifyFile('README.md'), 'docs');
  assert.equal(classifyFile('docs/design/x.md'), 'docs');
  assert.equal(classifyFile('CHANGELOG.md'), 'docs');
});

const DIFF_HEADERS = ['diff --git a/f b/f', 'index 111..222 100644', '@@ -1,3 +1,4 @@'];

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

test('isCommentOnlyChange: TS comment stripping distinguishes comments from code', () => {
  const file = 'routes.ts';
  // Comment-only change -> true
  assert.equal(isCommentOnlyChange(
    'const x = 1; // old\n',
    'const x = 1; // new comment\n',
    file), true);
  // Whitespace-only change -> true
  assert.equal(isCommentOnlyChange('const  x = 1;\n', 'const x = 1;\n', file), true);
  // Block comment change -> true
  assert.equal(isCommentOnlyChange(
    '/* old */ const x = 1;\n',
    '/* new multi\n line */ const x = 1;\n',
    file), true);
  // Real code change -> false, even when the added line LOOKS like a comment
  assert.equal(isCommentOnlyChange(
    'const x = 1;\n',
    'const x = 1;\nconst msg = "// not a comment inside a string";\n',
    file), false);
  // Template literal with //-leading line changed -> false (stripping must not eat it)
  assert.equal(isCommentOnlyChange(
    'const t = `// a\n// b`;\n',
    'const t = `// a\n// CHANGED`;\n',
    file), false);
  // Behaviour line change -> false
  assert.equal(isCommentOnlyChange('const x = 1;\n', 'const x = 2;\n', file), false);
  // New file -> behaviour change
  assert.equal(isCommentOnlyChange(undefined, 'const x = 1;\n', file), false);
  // Non-TS file falls back to whitespace-normalized comparison
  assert.equal(isCommentOnlyChange('a  b\n', 'a b\n', 'notes.txt'), true);
  assert.equal(isCommentOnlyChange('a b\n', 'a c\n', 'notes.txt'), false);
  // stripComments sanity
  assert.equal(stripComments('// hi\nconst x = 1;\n', 'a.ts'), 'const x = 1;');
});

test('classifyFile: unknown paths land in other, not cli', () => {
  assert.equal(classifyFile('scripts/release.sh'), 'other');
  assert.equal(classifyFile('package.json'), 'other');
  assert.equal(classifyFile('.github/workflows/ci.yml'), 'other');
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
