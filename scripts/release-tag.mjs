// Dependency-free release-tag helpers shared by the release tooling.
//
// Kept in their own module on purpose: scripts/desktop-update-manifest.mjs
// runs inside CI (desktop-feed-carry.yml) on a runner with no node_modules,
// and scripts/release-scope.mjs pulls in the TypeScript compiler for JSONC
// comment stripping. Anything that must work without an install imports from
// here; release-scope.mjs re-exports these for its existing consumers.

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
