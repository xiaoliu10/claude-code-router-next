// Antigravity terms-of-service invariants.
//
// The vendor's stated requirements for using Antigravity from another tool are:
//   1. do not modify the harness or the binary;
//   2. use only ACP or the headless CLI `-p` method;
//   3. do not use internal APIs;
//   4. do not pool accounts.
//
// This plugin satisfies them by construction (see
// docs/design/agy-tos-compliance.md). These tests are the regression net: they
// fail if a later change quietly adds an internal endpoint, another CLI
// surface, a spoofed client identity or a second account.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bridgePermissionOutcome } from '../src/transport.mjs';
import { enabledSettings } from '../src/settings.mjs';
import { validateManifest } from '../src/install.mjs';

const SRC = new URL('../src/', import.meta.url);
const sources = async () => {
  const files = (await readdir(SRC)).filter(name => name.endsWith('.mjs'));
  return Promise.all(files.map(async name => ({
    name, text: await readFile(fileURLToPath(new URL(name, SRC)), 'utf8'),
  })));
};

test('no internal Google API endpoint appears anywhere in the plugin', async () => {
  // The agent talks to Google itself; the plugin must never reach a model,
  // Code Assist or Antigravity backend directly.
  const forbidden = [
    /cloudcode-pa\.googleapis\.com/i,
    /generativelanguage\.googleapis\.com/i,
    /aiplatform\.googleapis\.com/i,
    /clients6\.google\.com/i,
    /play\.googleapis\.com/i,
    /\bcodeAssist\b/,
    /\bloadCodeAssist\b/,
    /\bonboardUser\b/,
  ];
  for (const { name, text } of await sources()) {
    for (const pattern of forbidden) {
      assert.ok(!pattern.test(text), `${name} must not reference ${pattern}`);
    }
  }
});

test('the only remote hosts are the vendor installer endpoints, HTTPS only', async () => {
  // Every http(s) literal in src must be loopback (the caller-tool MCP bridge),
  // a placeholder, or the pinned vendor updater / public payload bucket.
  const allowed = new Set([
    '127.0.0.1', 'localhost', 'example.com',
    'antigravity-cli-auto-updater-974169037036.us-central1.run.app',
    'storage.googleapis.com',
    // XML namespace identifiers for the card's inline svg icons: never fetched.
    'www.w3.org',
  ]);
  for (const { name, text } of await sources()) {
    for (const match of text.matchAll(/https?:\/\/([^\s'"`/\\)]+)/g)) {
      const host = match[1].replace(/^\$\{[^}]*\}/, '').split(':')[0];
      if (!host || host.includes('$')) continue; // interpolated loopback host
      assert.ok(allowed.has(host), `${name} references unexpected host ${host}`);
    }
  }
  const manifest = validateManifest(JSON.stringify({
    version: '1.5.15', sha512: 'a'.repeat(128),
    url: 'https://storage.googleapis.com/vendor/antigravity.tar.gz',
  }));
  assert.equal(new URL(manifest.url).protocol, 'https:');
  for (const url of ['http://storage.googleapis.com/vendor/a.tar.gz', 'https://evil.example.net/a.tar.gz']) {
    assert.throws(() => validateManifest(JSON.stringify({ version: '1.5.15', sha512: 'a'.repeat(128), url })));
  }
});

test('the CLI is only ever invoked through the supported surfaces', async () => {
  // `--version` (bounded probe), `acp --process-per-session` (the ACP method)
  // and `install` (the vendor bootstrapper's own handoff). No other subcommand,
  // no flag that rewrites the agent's behaviour, and no patching of the binary.
  // Scanned across ALL source files, so a spawn added elsewhere is caught too.
  for (const { name, text } of await sources()) {
    if (name === 'transport.mjs') {
      const spawnArgs = [...text.matchAll(/spawnChild\(\[([^\]]*)\]/g)].map(match => match[1]);
      assert.deepEqual(spawnArgs.map(args => args.replace(/['\s]/g, '')), ['--version', 'acp,--process-per-session']);
    }
    // No file may invoke the binary with any other surface than the ACP method,
    // the bounded version probe or the vendor install handoff.
    // Quoted-flag forms: comments may explain why a flag is NOT used, so only
    // a flag that actually appears as an argument string fails the scan.
    for (const forbidden of [/['"]\s*-p['"]/, /['"]--sandbox['"]/, /['"]\s*--headless['"]/, /['"]chat['"]\s*[,)]/]) {
      assert.ok(!forbidden.test(text), `${name} must not invoke ${forbidden}`);
    }
    // The binary file itself is never edited or re-signed after placement.
    for (const forbidden of [/writeFile\([^)]*targetBinary/i, /writeFile\([^)]*this\.binary/i, /appendFile\([^)]*targetBinary/i]) {
      assert.ok(!forbidden.test(text), `${name} must not contain ${forbidden}`);
    }
  }
  const installer = (await sources()).find(file => file.name === 'install.mjs').text;
  assert.ok(installer.includes("run(targetBinary, ['install']"));
  // The installer verifies the vendor checksum before placing anything, and
  // writes only the verified download (copy + chmod + rename), never the
  // executable bytes of a different source.
  assert.ok(installer.includes('sha512'));
  assert.ok(installer.includes('copyFile(binarySource, temporary)'));
});

test('the ACP client identifies itself honestly instead of impersonating the agent', async () => {
  const text = (await sources()).find(file => file.name === 'transport.mjs').text;
  const declaration = /const clientInfo = \{ name: '([^']+)', version: clientVersion\(\) \}/.exec(text);
  assert.ok(declaration, 'clientInfo must be a literal, auditable declaration');
  assert.equal(declaration[1], 'ccr-gemini-agy-acp');
  // No fabricated agent fingerprint: the plugin sets no User-Agent for the
  // CLI's own upstream calls and claims no antigravity/hub client version.
  for (const { name, text: source } of await sources()) {
    // Header-object form, headers.set form, case variants, and curl -H args.
    for (const forbidden of [
      /['"]user-agent['"]\s*:/i,
      /headers\.set\(\s*['"]user-agent['"]/i,
      /['"]-H['"]\s*,\s*['"]\s*User-Agent\s*:/i,
    ]) {
      assert.ok(!forbidden.test(source), `${name} must not set a User-Agent`);
    }
    assert.ok(!/hub\/\d/.test(source), `${name} must not claim an antigravity hub version`);
  }
});

test('one account per installation: no pooling, rotation or credential list is accepted', () => {
  const base = { enabled: true, binary: '/usr/local/bin/agy', authMethod: 'oauth-personal' };
  const resolved = enabledSettings(base);
  assert.deepEqual(Object.keys(resolved).sort(), ['authMethod', 'binary', 'maxWorkers', 'timeoutMs']);
  // A hand-edited sidecar cannot introduce a second account: unknown keys are
  // dropped, and the oauth method refuses any key material of its own.
  for (const extra of [
    { accounts: [{ apiKey: 'a' }, { apiKey: 'b' }] },
    { apiKeys: ['a', 'b'] },
    { rotation: ['a', 'b'] },
    { pool: { accounts: ['a', 'b'] } },
  ]) {
    assert.deepEqual(enabledSettings({ ...base, ...extra }), resolved);
  }
  assert.throws(() => enabledSettings({ ...base, apiKey: 'key-1' }));
  // The API-key method carries exactly one bounded key, never a list.
  const keyed = enabledSettings({ ...base, authMethod: 'gemini-api-key', apiKey: 'key-1' });
  assert.equal(keyed.apiKey, 'key-1');
  assert.throws(() => enabledSettings({ ...base, authMethod: 'gemini-api-key', apiKey: ['key-1', 'key-2'] }));
});

test('an approved permission can only ever name the caller-tool bridge', () => {
  const options = [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }];
  assert.deepEqual(bridgePermissionOutcome({ toolCall: { title: 'ccr-caller-tools:lookup' }, options }),
    { outcome: 'selected', optionId: 'yes' });
  // A native agent tool (shell, file write, ...) is never approved, so the
  // agent cannot gain host execution through this client's permission answer.
  for (const params of [
    { toolCall: { title: 'run_shell_command' }, options },
    { toolCall: { title: 'write_file' }, options },
    {},
    null,
  ]) {
    assert.deepEqual(bridgePermissionOutcome(params), { outcome: 'cancelled' });
  }
});