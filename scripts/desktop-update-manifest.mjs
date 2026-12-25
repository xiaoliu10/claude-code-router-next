// Carry forward or verify the signed desktop-update.json feed asset.
//
// Policy (docs/design/desktop-self-update.md step 4): when a release ships no
// new desktop bundle, the previous release's desktop-update.json must be
// attached to the new release VERBATIM so the fixed updater feed
// releases/latest/download/desktop-update.json keeps serving the last signed
// desktop version. This tool downloads the newest complete signed desktop
// asset set, validates it, and (with --upload) attaches the manifest to the
// target release. It refuses to overwrite an existing asset unless the bytes
// are identical, and refuses to invent manifest content.
//
// Subcommands:
//   carry  --tag <release-tag> [--upload] [--out <dir>]
//   ensure --tag <release-tag> [--dry-run] [--out <dir>]
//   verify-feed
//
// CLI entry guard note: isMain compares the real path of argv[1] against
// import.meta.url (Node resolves /tmp -> /private/tmp on macOS), and the
// catch prints instead of silently swallowing — a silent guard failure makes
// the whole command look like a no-op success.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseProjectTag, compareProjectTags } from './release-tag.mjs';

const REPO = 'xiaoliu10/claude-code-router-next';
const INSTALLER_RE = /^CCR-Desktop_.+_x64-setup\.exe$/;
const TARGET_KEY = 'windows-x86_64-nsis';

export function gh(args, opts = {}) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
}

function ghJson(args) {
  return JSON.parse(gh(args));
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function compareDesktopVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

// Structural validation shared by carry and verify-feed. Returns the manifest
// or throws with a precise reason.
export function validateManifest(manifestBytes) {
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    throw new Error('manifest is not valid JSON');
  }
  const errors = [];
  if (typeof manifest.version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(manifest.version)) {
    errors.push('version must be a stable desktop semver');
  }
  const platform = manifest.platforms && manifest.platforms[TARGET_KEY];
  if (!platform || typeof platform !== 'object') {
    errors.push('platforms.' + TARGET_KEY + ' missing');
  } else {
    if (typeof platform.signature !== 'string' || !platform.signature.trim()) {
      errors.push('signature empty');
    }
    const url = typeof platform.url === 'string' ? platform.url : '';
    const base = 'https://github.com/' + REPO + '/releases/download/';
    if (!url.startsWith(base)) {
      errors.push('url must start with ' + base);
    } else {
      const rest = url.slice(base.length);
      const [tag, asset] = rest.split('/');
      if (!parseProjectTag(tag)) errors.push('url tag ' + JSON.stringify(tag) + ' is not a project tag');
      if (!INSTALLER_RE.test(asset || '')) errors.push('url asset ' + JSON.stringify(asset) + ' is not a desktop installer');
      if (tag && asset && asset !== 'CCR-Desktop_' + manifest.version + '_x64-setup.exe') {
        errors.push('url asset name does not match manifest version');
      }
    }
  }
  if (errors.length) throw new Error('manifest invalid: ' + errors.join('; '));
  return manifest;
}

// List releases with their asset names (name is enough; digests come from the
// asset API when needed).
export function listReleases() {
  return ghJson(['api', 'repos/' + REPO + '/releases?per_page=100', '--paginate', '--jq', '.'])
    .map((rel) => ({
      tagName: rel.tag_name, draft: rel.draft, prerelease: rel.prerelease,
      assets: (rel.assets || []).map((a) => a.name),
      digests: Object.fromEntries((rel.assets || []).map((a) => [a.name, a.digest || null])),
    }));
}

// Pick the newest release that owns a complete signed desktop set.
export function pickCarrySource(releases, excludeTag) {
  const usable = releases.filter((rel) => {
    if (rel.tagName === excludeTag || rel.draft || rel.prerelease) return false;
    if (!parseProjectTag(rel.tagName)) return false;
    const names = rel.assets || [];
    return names.includes('desktop-update.json') &&
      names.some((n) => INSTALLER_RE.test(n)) &&
      names.some((n) => n.endsWith('.sig'));
  });
  usable.sort((a, b) => compareProjectTags(b.tagName, a.tagName));
  return usable[0] || null;
}

function ghDownload(tag, asset, parentDir) {
  gh(['release', 'download', tag, '--repo', REPO, '--pattern', asset, '--dir', parentDir, '--clobber']);
}

// Full carry flow: resolve source release, download + validate its manifest,
// cross-check installer/sig assets on the source tag, optionally upload.
export async function carry({ targetTag, upload = false, outDir }) {
  if (!parseProjectTag(targetTag)) {
    throw new Error('target tag ' + JSON.stringify(targetTag) + ' is not a stable project tag');
  }
  const releases = listReleases();
  const source = pickCarrySource(releases, targetTag);
  if (!source) {
    throw new Error('no prior release carries a complete signed desktop asset set');
  }
  const report = { targetTag, sourceTag: source.tagName, checks: [] };
  const check = (name, ok, detail) => report.checks.push({ name, ok, detail });

  mkdirSync(outDir, { recursive: true });
  ghDownload(source.tagName, 'desktop-update.json', outDir);
  const manifestPath = join(outDir, 'desktop-update.json');
  const manifestBytes = readFileSync(manifestPath);
  const manifest = validateManifest(manifestBytes);
  check('manifest-parses', true, 'version=' + manifest.version + ' from ' + source.tagName);

  // Cross-check the manifest's installer exists on the source tag with the
  // expected name (transport truth), and the sig asset exists too.
  const srcInstaller = 'CCR-Desktop_' + manifest.version + '_x64-setup.exe';
  check('source-installer-present', source.assets.includes(srcInstaller), srcInstaller);
  check('source-sig-present', source.assets.includes(srcInstaller + '.sig'), srcInstaller + '.sig');

  const failed = report.checks.filter((c) => !c.ok);
  if (failed.length) {
    throw new Error('source checks failed, refusing to continue: ' + failed.map((c) => c.name).join(', '));
  }

  if (upload) {
    // Refuse to clobber an existing differing asset on the target.
    const target = releases.find((rel) => rel.tagName === targetTag);
    if (!target) throw new Error('target release ' + targetTag + ' not found');
    // If the target already ships a NEWER installer than the carried manifest
    // announces, carrying would pin desktop clients to the older version.
    const newerInstaller = (target.assets || []).find((n) => {
      const m = n.match(/^CCR-Desktop_(\d+\.\d+\.\d+)_x64-setup\.exe$/);
      return m && compareDesktopVersions(m[1], manifest.version) > 0;
    });
    if (newerInstaller) {
      throw new Error('target ' + targetTag + ' already ships a newer desktop installer (' + newerInstaller +
        '); stage the real manifest via apps/desktop/scripts/desktop-update-release.mjs instead of carrying ' + manifest.version);
    }
    if ((target.assets || []).includes('desktop-update.json')) {
      const scratch = join(outDir, '.existing');
      mkdirSync(scratch, { recursive: true });
      ghDownload(targetTag, 'desktop-update.json', scratch);
      const existingBytes = readFileSync(join(scratch, 'desktop-update.json'));
      if (!existingBytes.equals(manifestBytes)) {
        throw new Error('target already has a DIFFERENT desktop-update.json; refusing to overwrite');
      }
      check('target-asset-identical', true, 'already uploaded verbatim');
      report.uploaded = false;
      report.result = 'already-present-identical';
      return report;
    }
    gh(['release', 'upload', targetTag, manifestPath, '--repo', REPO]);
    report.uploaded = true;
    report.result = 'uploaded';
  } else {
    report.uploaded = false;
    report.result = 'dry-run';
  }
  return report;
}

// Verify the fixed latest feed serves a healthy manifest.
export async function verifyFeed() {
  const url = 'https://github.com/' + REPO + '/releases/latest/download/desktop-update.json';
  const res = await fetch(url, { redirect: 'follow' });
  const body = Buffer.from(await res.arrayBuffer());
  if (!res.ok) throw new Error('feed returned HTTP ' + res.status);
  const manifest = validateManifest(body);
  const report = { url, httpStatus: res.status, version: manifest.version,
    installerUrl: manifest.platforms[TARGET_KEY].url, checks: [] };
  // The installer URL must resolve (HEAD). GitHub release assets redirect to a
  // signed CDN URL; any OK response proves resolvability.
  const head = await fetch(manifest.platforms[TARGET_KEY].url, { method: 'HEAD', redirect: 'follow' });
  report.installerHttpStatus = head.status;
  report.checks.push({ name: 'installer-resolves', ok: head.ok, detail: 'HTTP ' + head.status });
  if (!head.ok) throw new Error('installer URL returned HTTP ' + head.status);
  return report;
}

// True while a signed desktop installer build for this exact tag is still
// running: its release will gain a real feed shortly, so ensure must not race
// it with a stale carry.
function desktopBuildInFlight(tag) {
  // Workflow-scoped endpoint with server-side filters: only this tag's
  // dispatch runs are returned, so one unpaginated page is exact (a single
  // tag cannot have 100 concurrent installer runs).
  const output = gh(['api',
    'repos/' + REPO + '/actions/workflows/windows-installer.yml/runs'
    + '?event=workflow_dispatch&branch=' + tag + '&per_page=100',
    '--jq', '[.workflow_runs[] | select(.status == "in_progress" or .status == "queued" or .status == "waiting")] | length',
  ]);
  return Number.parseInt(output.trim(), 10) > 0;
}

// Decide what a published release needs for the fixed feed to stay healthy.
// Pure so CI tests can pin the table without network access.
export function ensureDecision(target) {
  if (!target) return { action: 'error', reason: 'target-missing' };
  if (target.draft || target.prerelease) {
    // Drafts and prereleases never serve releases/latest, so they cannot
    // break the feed and the carry tool refuses them as targets anyway.
    return { action: 'skip', reason: 'target-not-latest-eligible' };
  }
  const assets = target.assets || [];
  if (assets.includes('desktop-update.json')) {
    // The release ships its own signed feed (windows-installer.yml staged it).
    return { action: 'skip', reason: 'feed-already-present' };
  }
  if (assets.some((name) => INSTALLER_RE.test(name))) {
    // A desktop bundle without its feed yet: the desktop workflow owns this
    // release's manifest; carrying the old one would fight it.
    return { action: 'skip', reason: 'desktop-release-stages-own-feed' };
  }
  return { action: 'carry', reason: 'npm-only-release-needs-carried-feed' };
}

// Post-release safety net for the exact incident this file exists for: an
// npm-only release becomes releases/latest without a desktop-update.json and
// every installed desktop loses its update feed. Skips are no-ops by design;
// only the npm-only path acts, and it always ends with a healthy-feed proof.
export async function ensure({ targetTag, upload = true, outDir }) {
  if (!parseProjectTag(targetTag)) {
    throw new Error('target tag ' + JSON.stringify(targetTag) + ' is not a stable project tag');
  }
  const target = listReleases().find((rel) => rel.tagName === targetTag);
  const decision = ensureDecision(target);
  const report = { targetTag, decision };
  if (decision.action === 'error') {
    throw new Error('target release ' + targetTag + ' not found; create the GitHub release first, then rerun ensure');
  }
  if (decision.action === 'skip' || !upload) return report;
  // A signed desktop build for this tag that is still running means the
  // release will gain its own real feed shortly; carrying now would race it
  // and pin clients to the old desktop version. Fail closed (an API hiccup
  // aborts the run and the workflow can be re-run) rather than risk a stale
  // carry that the signer cannot overwrite.
  const inFlight = desktopBuildInFlight(targetTag);
  report.checks = [{ name: 'desktop-build-in-flight', ok: !inFlight, detail: inFlight ? 'windows-installer run in progress for this tag' : 'none' }];
  if (inFlight) {
    report.decision = { action: 'skip', reason: 'desktop-build-in-flight' };
    return report;
  }
  await carry({ targetTag, upload: true, outDir });
  report.carried = true;
  // Freshly uploaded assets can briefly 404 through the CDN, so a successful
  // carry retries the feed proof instead of turning green into red.
  let feed;
  for (let attempt = 1; ; attempt++) {
    try {
      feed = await verifyFeed();
      break;
    } catch (error) {
      if (attempt >= 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  report.feed = { httpStatus: feed.httpStatus, version: feed.version, installerHttpStatus: feed.installerHttpStatus };
  return report;
}

// ---- CLI ----
export function isMainEntry(importMetaUrl) {
  if (!process.argv[1]) return false;
  try {
    // Node reports import.meta.url through the real path (macOS /tmp -> /private/tmp),
    // so resolve argv[1] through realpath before comparing.
    return importMetaUrl === pathToFileURL(realpathSync(resolve(process.argv[1]))).href;
  } catch (error) {
    console.error('isMainEntry check failed:', error && error.message);
    return false;
  }
}

if (isMainEntry(import.meta.url)) {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const get = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  (async () => {
    try {
      if (cmd === 'carry') {
        const tag = get('--tag');
        if (!tag) throw new Error('carry requires --tag <release-tag>');
        const outDir = get('--out') || join(process.cwd(), '.desktop-carry');
        const report = await carry({ targetTag: tag, upload: args.includes('--upload'), outDir });
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      if (cmd === 'verify-feed') {
        const report = await verifyFeed();
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      if (cmd === 'ensure') {
        const tag = get('--tag');
        if (!tag) throw new Error('ensure requires --tag <release-tag>');
        const outDir = get('--out') || join(process.cwd(), '.desktop-carry');
        const report = await ensure({ targetTag: tag, upload: !args.includes('--dry-run'), outDir });
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      throw new Error('usage: node scripts/desktop-update-manifest.mjs carry|ensure|verify-feed ...');
    } catch (error) {
      console.error('desktop-update-manifest: ' + error.message);
      process.exit(1);
    }
  })();
}
