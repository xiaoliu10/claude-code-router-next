# AGENTS.md

Guidance for AI coding agents working in this repository.

## Code Changes

- Whenever you write or modify code, dispatch a separate subagent to perform a code review of the changes before considering the work done. Do not self-review.
- Feed the reviewer the diff (or changed files) with enough context, then fix the reported issues (or explicitly justify why a finding is a non-issue) before continuing to the next step.
- For large changes with clearly separable modules, split the work and develop with multiple subagents in parallel (one subagent per module), then integrate the results and review the combined diff.

## Pull Requests

- After submitting a pull request, always follow up on the automated review results (GitHub Copilot code review and any other review bots) before moving on to the next step.
- Address the review comments, or explicitly confirm they are non-issues, and push fixes as needed. Only proceed once the review findings are resolved.

## Release Artifacts, Backups & Disk Hygiene

- Never stage release artifacts (installers, signed packages, `desktop-update.json`) or pre-upgrade backups in the user's document folders (`~/Documents` — shown as 文稿 on a Chinese macOS — `~/Desktop`, `~/Downloads`) unless the user explicitly names that path. Those folders hold the user's own content, no worktree or branch cleanup discipline covers them, and leftovers accumulate invisibly across releases — a past release cycle left ~1 GB of installer candidates from nine releases in `~/Documents` before the user noticed.
- Stage under `apps/desktop/src-tauri/target/` — `release/bundle/` for the Tauri bundle and `desktop-release/` for the signed `.exe` / `.exe.sig` / `desktop-update.json` written by `apps/desktop/scripts/desktop-update-release.mjs` — or in `/tmp` for transient files; both are git-ignored (`/target/` in `apps/desktop/src-tauri/.gitignore`). Never stage inside any `dist/`: it is the npm publish payload (`files: ['dist/*']` in `scripts/release.sh`) and `scripts/build-cli.js` wipes and recreates it on every build. Verify any other path with `git check-ignore -v <path>` first — `.artifacts/`, `artifacts/`, `release/`, `.release-backup/`, `packages/cli/.backup/` and `package.publish.json` are not ignored today.
- Once the GitHub Release assets are uploaded and verified (`shasum -a 256 <file>` against the asset's `digest` field, `sha256:<hex>` — strip the prefix), delete only the staging files this session created, after listing them to the user; never delete user files, installed app files or rollback anchors. When `digest` is null or the release carries no assets, record the locally computed hash in the wrap-up instead of claiming verification.
- Keep rollback anchors in a sibling directory of the install root (not inside it), named `<install>-backup-<version>`, at most one per installation — delete older anchors in the same session — and record the path in the wrap-up note. Config rollback already uses CCR's own `config.backup.{timestamp}.json` rotation. `config.json` and `codex-credentials.json` copies hold credentials in plaintext: keep them out of user document folders and never commit them.
- Every task wrap-up message lists the intermediate artifacts it created (paths and sizes) and what was cleaned up, so the user never has to discover leftovers.
