import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureDecision, validateManifest } from '../../../scripts/desktop-update-manifest.mjs';

const release = (over = {}) => ({ tagName: 'v2.3.2461', draft: false, prerelease: false, assets: [], ...over });

test('ensure carries the feed for an npm-only release', () => {
  assert.deepEqual(ensureDecision(release()), { action: 'carry', reason: 'npm-only-release-needs-carried-feed' });
});

test('ensure skips a release that already carries the feed', () => {
  assert.deepEqual(ensureDecision(release({ assets: ['desktop-update.json'] })), { action: 'skip', reason: 'feed-already-present' });
});

test('the manifest check wins over installers: a desktop release with its own feed is skipped', () => {
  const assets = ['desktop-update.json', 'CCR-Desktop_0.1.22_x64-setup.exe', 'CCR-Desktop_0.1.22_x64-setup.exe.sig'];
  assert.deepEqual(ensureDecision(release({ assets })), { action: 'skip', reason: 'feed-already-present' });
});

test('ensure skips desktop releases whose workflow stages their own feed', () => {
  const assets = ['CCR-Desktop_0.1.22_x64-setup.exe', 'CCR-Desktop_0.1.22_x64-setup.exe.sig'];
  assert.deepEqual(ensureDecision(release({ assets })), { action: 'skip', reason: 'desktop-release-stages-own-feed' });
});

test('ensure skips drafts and prereleases because they never serve releases/latest', () => {
  assert.equal(ensureDecision(release({ draft: true })).action, 'skip');
  assert.equal(ensureDecision(release({ prerelease: true })).action, 'skip');
});

test('ensure reports a missing target release as an error decision', () => {
  assert.deepEqual(ensureDecision(null), { action: 'error', reason: 'target-missing' });
});

test('non-desktop assets do not claim the desktop-release path', () => {
  const assets = ['claude-code-router-next-2.3.2461.tgz', 'desktop-update-notes.md'];
  assert.deepEqual(ensureDecision(release({ assets })), { action: 'carry', reason: 'npm-only-release-needs-carried-feed' });
});

const manifestFixture = {
  version: '0.1.21',
  platforms: {
    'windows-x86_64-nsis': {
      signature: 'dHJ1c3RlZCBmaXh0dXJlIHNpZ25hdHVyZQ==',
      url: 'https://github.com/xiaoliu10/claude-code-router-next/releases/download/v2.3.2458/CCR-Desktop_0.1.21_x64-setup.exe',
    },
  },
};

test('validateManifest accepts a carried feed with a signed installer', () => {
  const manifest = validateManifest(Buffer.from(JSON.stringify(manifestFixture)));
  assert.equal(manifest.version, '0.1.21');
});

test('validateManifest rejects an empty signature', () => {
  const bad = structuredClone(manifestFixture);
  bad.platforms['windows-x86_64-nsis'].signature = '   ';
  assert.throws(() => validateManifest(Buffer.from(JSON.stringify(bad))), /signature empty/);
});
