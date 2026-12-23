// Release scope classification for the CCR monorepo.
//
// Purpose: decide mechanically what a release affects so the release script can
// enforce the desktop/CLI shipping policy instead of relying on the operator's
// memory:
//   - behaviour changes in packages/core/src or packages/shared/src are shipped
//     by BOTH the npm CLI and the bundled desktop runtime -> the desktop
//     installer must be rebuilt (version bumped) for the same release;
//   - when the desktop bundle is unchanged, the previous signed
//     desktop-update.json must be carried forward onto the new release so the
//     fixed updater feed keeps working.
//
// Behaviour-change detection compares each changed file's source with comments
// stripped (via the TypeScript compiler), so template-literal text that starts
// with "//" is NOT mistaken for a comment. Whitespace-only changes count as
// non-behaviour. The comparison runs against the WORKING TREE (what release.sh
// publishes), including untracked files: a new shared-runtime file is always a
// behaviour change.

import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const STABLE_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function isStableSemver(version) {
  return typeof version === 'string' && STABLE_SEMVER.test(version);
}

// Numeric per-segment comparison for project tags like v2.3.2458 (suffix rules
// mirror the release gate in scripts/release.sh: plain numeric segments only).
export function parseProjectTag(tag) {
  const m = typeof tag === 'string' && tag.match(/^v(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareProjectTags(a, b) {
  const pa = parseProjectTag(a);
  const pb = parseProjectTag(b);
  if (!pa || !pb) return NaN;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

// Classify one repo-relative path. Unknown paths land in "other" which is
// release-relevant but never satisfies the desktop rule.
export function classifyFile(path) {
  if (
    path.endsWith('README.md') || path.endsWith('README_en.md') ||
    path.endsWith('CHANGELOG.md') || path.endsWith('CHANGELOG-archive.md') ||
    path.startsWith('docs/') || path.endsWith('.md') || path.endsWith('.txt')
  ) {
    return 'docs';
  }
  if (path.startsWith('apps/desktop/')) return 'desktop';
  if (path.startsWith('packages/plugins/')) return 'plugin';
  if (path.startsWith('packages/core/src/') || path.startsWith('packages/shared/src/')) {
    return 'shared-core';
  }
  return 'other';
}

// Strip every comment (leading + trailing trivia ranges) from TS/JS source and
// normalize whitespace. Files whose stripped forms are equal differ only in
// comments and/or whitespace, i.e. no behaviour change. Non-TS extensions fall
// back to a plain whitespace-normalized comparison (fail closed for anything
// we cannot parse: content that differs stays a behaviour change).
export function stripComments(text, fileName) {
  if (!/\.(tsx?|jsx?|mts?|cts|mjs|cjs)$/.test(fileName)) {
    return text.replace(/\s+/g, ' ').trim();
  }
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, /*setParentNodes*/ false);
  // Collect EVERY comment range once by walking all full-start positions of
  // nodes plus the file start; duplicates are harmless (second slice is a no-op
  // once the range is removed), but overlapping removals must go end-first.
  const positions = [0];
  const visit = (node) => {
    positions.push(node.getFullStart(), node.end);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const ranges = [];
  for (const pos of positions) {
    for (const r of ts.getLeadingCommentRanges(sf.text, pos) || []) ranges.push(r);
    for (const r of ts.getTrailingCommentRanges(sf.text, pos) || []) ranges.push(r);
  }
  ranges.sort((a, b) => b.pos - a.pos);
  let out = sf.text;
  let lastPos = Infinity;
  for (const r of ranges) {
    if (r.end > lastPos) continue; // inside an already-removed range
    if (r.kind === ts.SyntaxKind.SingleLineCommentTrivia || r.kind === ts.SyntaxKind.MultiLineCommentTrivia) {
      out = out.slice(0, r.pos) + out.slice(r.end);
      lastPos = r.pos;
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

// True when the two versions of a file differ only in comments/whitespace.
export function isCommentOnlyChange(prevText, headText, fileName) {
  if (prevText === undefined) return false; // new file -> behaviour change
  return stripComments(prevText, fileName) === stripComments(headText, fileName);
}

export function requiredDesktopAction({
  sharedCoreBehaviorChange, desktopVersionChanged, acknowledged, hasSourceRelease,
}) {
  if (desktopVersionChanged) return { action: 'ship-desktop', fatal: false };
  if (sharedCoreBehaviorChange) {
    return acknowledged
      ? { action: 'ship-desktop-acknowledged', fatal: false }
      : { action: 'ship-desktop-required', fatal: true };
  }
  return hasSourceRelease
    ? { action: 'carry-manifest', fatal: false }
    : { action: 'no-signed-desktop-history', fatal: false };
}

function runGit(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function gitShowOrNull(root, ref, file) {
  try {
    return runGit(root, ['show', ref + ':' + file]);
  } catch {
    return undefined;
  }
}

// The desktop version that actually ships lives in tauri.conf.json (installer
// asset name + desktop-update.json version); Cargo.toml must agree with it.
const DESKTOP_VERSION_FILES = [
  'apps/desktop/src-tauri/tauri.conf.json',
  'apps/desktop/src-tauri/Cargo.toml',
];

function readDesktopVersions(root, ref, readWorkingTree) {
  const versions = DESKTOP_VERSION_FILES.map((file) => {
    let text;
    if (readWorkingTree) {
      try {
        text = readFileSync(join(root, file), 'utf8');
      } catch {
        throw new Error('cannot read working-tree file ' + file);
      }
    } else {
      text = gitShowOrNull(root, ref, file);
      if (text === undefined) throw new Error('cannot read ' + file + ' from ' + ref);
    }
    if (file.endsWith('.json')) {
      const v = JSON.parse(text).version;
      if (!isStableSemver(v)) throw new Error('bad desktop version in ' + file + ' @ ' + (readWorkingTree ? 'worktree' : ref));
      return v;
    }
    const m = text.match(/^version\s*=\s*"([^"]+)"/m);
    if (!m || !isStableSemver(m[1])) throw new Error('bad desktop version in ' + file + ' @ ' + (readWorkingTree ? 'worktree' : ref));
    return m[1];
  });
  if (versions[0] !== versions[1]) {
    throw new Error('desktop version mismatch: tauri.conf.json=' + versions[0] + ' Cargo.toml=' + versions[1]);
  }
  return versions[0];
}

// Gate entry point. Returns a report object.
//   prevTag    newest project tag strictly older than the release being made
//   maxTag     the release tag itself; prevTag must be strictly older
// The diff covers prevTag..WORKING TREE (tracked + untracked), because
// release.sh publishes the working tree.
export function computeReleaseScope({ root, prevTag, maxTag, acknowledged = false }) {
  if (!parseProjectTag(prevTag)) {
    throw new Error('prev tag ' + JSON.stringify(prevTag) + ' is not a stable project tag');
  }
  if (maxTag !== undefined) {
    if (!parseProjectTag(maxTag)) throw new Error('max tag ' + JSON.stringify(maxTag) + ' is not a stable project tag');
    if (compareProjectTags(prevTag, maxTag) >= 0) {
      throw new Error('prev tag ' + prevTag + ' is not strictly older than ' + maxTag + ' (self-comparison would no-op the gate)');
    }
  }
  const tracked = runGit(root, ['diff', '--name-only', prevTag])
    .split('\n').map((s) => s.trim()).filter(Boolean);
  const untracked = runGit(root, ['ls-files', '--others', '--exclude-standard'])
    .split('\n').map((s) => s.trim()).filter(Boolean);
  const changed = [...new Set([...tracked, ...untracked])];
  if (changed.length === 0) {
    throw new Error('empty change set vs ' + prevTag + ' — nothing to classify; refusing to pass the gate vacuously');
  }
  const scope = { docs: [], desktop: [], plugin: [], 'shared-core': [], other: [] };
  for (const file of changed) scope[classifyFile(file)].push(file);

  const headText = (file) => {
    try { return readFileSync(join(root, file), 'utf8'); } catch { return undefined; }
  };
  const sharedCoreBehaviorChange = scope['shared-core'].some((file) => {
    const prev = gitShowOrNull(root, prevTag, file);
    return !isCommentOnlyChange(prev, headText(file), file);
  });

  const desktopPrev = readDesktopVersions(root, prevTag, false);
  const desktopHead = readDesktopVersions(root, undefined, true);
  const desktopVersionChanged = desktopPrev !== desktopHead;

  const report = {
    prevTag,
    changedFiles: changed.length,
    scope: Object.fromEntries(Object.entries(scope).map(([k, v]) => [k, v.length])),
    sharedCoreFiles: scope['shared-core'],
    sharedCoreBehaviorChange,
    desktop: { prevVersion: desktopPrev, version: desktopHead, changed: desktopVersionChanged },
    acknowledged,
  };
  report.required = requiredDesktopAction({
    sharedCoreBehaviorChange, desktopVersionChanged, acknowledged, hasSourceRelease: true,
  });
  return report;
}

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
  const get = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const root = get('--root');
  const prevTag = get('--prev');
  const maxTag = get('--max-tag');
  if (args[0] !== 'scope' || !root || !prevTag) {
    console.error('usage: node scripts/release-scope.mjs scope --root <repo> --prev <tag> [--max-tag <tag>] [--ack]');
    process.exit(2);
  }
  const ackEnv = process.env.DESKTOP_SCOPE_ACK;
  const ack = args.includes('--ack');
  if ((ackEnv !== undefined || ack) && (!ackEnv || !ackEnv.trim())) {
    console.error('DESKTOP_SCOPE_ACK requires a non-empty documented reason, e.g. DESKTOP_SCOPE_ACK="<理由>"');
    process.exit(2);
  }
  let report;
  try {
    report = computeReleaseScope({ root, prevTag, maxTag, acknowledged: ack });
  } catch (error) {
    console.error('release scope gate error: ' + error.message);
    process.exit(1);
  }
  console.log(JSON.stringify(report, null, 2));
  if (report.required.fatal) {
    console.error([
      '',
      '❌ Desktop 发布闸门未通过：共享运行时（packages/core|shared/src）存在行为变化，',
      '   但 Desktop 版本没有提升。共享运行时由 CLI 与 Desktop 内置 bundle 同时承载，',
      '   必须同版发布 Desktop 安装包（apps/desktop/src-tauri/{Cargo.toml,tauri.conf.json} +',
      '   Windows installer 工作流 signed_release），或以记录在案的明确理由放行：',
      '   DESKTOP_SCOPE_ACK="<理由>" node scripts/release-scope.mjs scope --root . --prev <tag> --ack',
    ].join('\n'));
    process.exit(1);
  }
  console.error('✅ Desktop 发布闸门通过（' + report.required.action + '）');
}
