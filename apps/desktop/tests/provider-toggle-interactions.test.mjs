import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness } from './control-center-interactions.test.mjs';

const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const NAME = 'alpha.example.com';

function toggleHarness(overrides = {}) {
  return harness({
    quota_snapshot: () => ({
      online: true,
      providers: [
        { name: NAME, enabled: true, managed: false, status: 'ready', windows: [] },
        { name: 'managed.example.com', enabled: true, managed: true, status: 'ready', windows: [] },
      ],
    }),
    ...overrides,
  });
}

const card = (h, name) =>
  h.id('list').querySelectorAll('.card').find(li => li.dataset.provider === name);
const switchFor = (h, name) => card(h, name).querySelector('[data-enable]');

test('enable switch reflects the snapshot and writes provider_set_enabled on change', async () => {
  const h = toggleHarness();
  await flush();

  const sw = switchFor(h, NAME);
  assert.equal(sw.checked, true);
  assert.equal(sw.disabled, false);
  assert.equal(sw.getAttribute('role'), 'switch');
  assert.equal(sw.getAttribute('aria-checked'), 'true');

  sw.checked = false;
  sw.fire('click');
  await flush();

  const writes = h.calls.filter(c => c.cmd === 'provider_set_enabled');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].args.name, NAME);
  assert.equal(writes[0].args.enabled, false);
  assert.equal(Object.keys(writes[0].args).length, 2);
});

test('managed provider keeps the switch disabled so no write can leave the card', async () => {
  const h = toggleHarness();
  await flush();

  const sw = switchFor(h, 'managed.example.com');
  assert.equal(sw.disabled, true);
  sw.click(); // harness click() is a no-op while disabled
  await flush();
  assert.equal(h.calls.some(c => c.cmd === 'provider_set_enabled'), false);
});

test('a failed write rolls the switch back and surfaces an error', async () => {
  const h = toggleHarness({
    provider_set_enabled: () => Promise.reject(new Error('PROVIDER_UNCONFIRMED')),
  });
  await flush();

  const sw = switchFor(h, NAME);
  sw.checked = false;
  sw.fire('click');
  await flush();

  assert.equal(sw.checked, true, 'switch rolls back to the last snapshot value');
  assert.match(card(h, NAME).querySelector('.card-error').textContent, /操作失败/);
});
