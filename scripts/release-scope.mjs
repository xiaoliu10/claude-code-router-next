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
// Comment-only/whitespace-only diffs in the shared runtime do NOT count as
// behaviour changes. Detection is intentionally conservative: anything the
// classifier cannot prove is a comment is treated as a behaviour change.

import { execFileSync } from 'node:child_process';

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
  return 'cli';
}

// True when every added/removed line of a single-file unified diff is a
// comment, a blank line, or block-comment scaffolding. Fails closed: an empty
// diff, a binary-looking diff, or any code-looking line returns false.
export function isCommentOnlyDiff(diffText) {
  if (typeof diffText !== 'string' || diffText.length === 0) return false;
  let sawChange = false;
  for (const raw of diffText.split('\n')) {
    // Skip file headers before the +/- classification: "--- a/x" and "+++ b/x"
    // also start with '-'/'+' but are not changed lines.
    if (raw.startsWith('--- ') || raw.startsWith('+++ ')) continue;
    let body;
    if (raw.startsWith('+')) body = raw.slice(1);
    else if (raw.startsWith('-')) body = raw.slice(1);
    else continue; // diff headers, @@ hunks, context lines
    const t = body.trim();
    if (t === '') continue; // blank line changes carry no behaviour
    if (t.startsWith('//')) { sawChange = true; continue; }
    if (t.startsWith('/*') || t.startsWith('* ') || t === '*' || t === '*/') {
      sawChange = true; continue;
    }
    return false; // looks like real code -> behaviour change
  }
  return sawChange;
}

// Select the release a desktop-update.json should be carried forward from:
// the newest release (project tag order) that still owns a complete signed
// desktop asset set and is not the target itself.
export function pickSourceRelease(releases, excludeTag) {
  const usable = (releases || []).filter((rel) => {
    if (!rel || typeof rel.tagName !== 'string') return false;
    if (rel.tagName === excludeTag) return false;
    if (!parseProjectTag(rel.tagName)) return false;
    const names = rel.assets || [];
    const hasInstaller = names.some((n) => /^CCR-Desktop_.+_x64-setup\.exe$/.test(n));
    const hasSig = names.some((n) => n.endsWith('.sig'));
    return names.includes('desktop-update.json') && hasInstaller && hasSig;
  });
  usable.sort((a, b) => compareProjectTags(b.tagName, a.tagName));
  return usable[0] || null;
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

function readDesktopVersionAt(root, ref) {
  const toml = runGit(root, ['show', ref + ':apps/desktop/src-tauri/Cargo.toml']);
  const m = toml.match(/^version\s*=\s*"([^"]+)"/m);
  if (!m || !isStableSemver(m[1])) throw new Error('cannot read desktop version from ' + ref);
  return m[1];
}

// Gate entry point. Returns a report object.
export function computeReleaseScope({ root, prevTag, acknowledged = false }) {
  if (!parseProjectTag(prevTag)) {
    throw new Error('prev tag ' + JSON.stringify(prevTag) + ' is not a stable project tag');
  }
  const changed = runGit(root, ['diff', '--name-only', prevTag + '..HEAD'])
    .split('\n').map((s) => s.trim()).filter(Boolean);
  const scope = { docs: [], desktop: [], plugin: [], 'shared-core': [], cli: [], other: [] };
  for (const file of changed) scope[classifyFile(file)].push(file);

  const sharedCoreBehaviorChange = scope['shared-core'].some((file) =>
    !isCommentOnlyDiff(runGit(root, ['diff', prevTag + '..HEAD', '--', file])));

  const desktopPrev = readDesktopVersionAt(root, prevTag);
  const desktopHead = readDesktopVersionAt(root, 'HEAD');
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

if (process.argv[1] && process.argv[1].endsWith('release-scope.mjs')) {
  const args = process.argv.slice(2);
  const get = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const root = get('--root');
  const prevTag = get('--prev');
  if (!root || !prevTag) {
    console.error('usage: node scripts/release-scope.mjs scope --root <repo> --prev <tag> [--ack]');
    process.exit(2);
  }
  const ack = args.includes('--ack') || Boolean(process.env.DESKTOP_SCOPE_ACK);
  if (process.env.DESKTOP_SCOPE_ACK && !args.includes('--ack')) {
    console.error('set --ack together with DESKTOP_SCOPE_ACK=<reason>');
    process.exit(2);
  }
  let report;
  try {
    report = computeReleaseScope({ root, prevTag, acknowledged: ack });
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
