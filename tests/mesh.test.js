'use strict';
// Offline tests for the MeshMonitor alert mode (`--watch`). Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const co = require('../index.js');

const S = (over = {}) => ({ ...co.loadMeshSettings(['--watch=status'], {}), ...over });
const H = (over = {}) => ({ ...co.loadMeshSettings(['--watch=home'], { CO_HOME_LABEL: 'AT&T' }), ...over });
const MIN = 60000;

const statuspage = (incidents) => JSON.stringify({ page: {}, components: [], incidents, scheduled_maintenances: [], status: {} });

test('Statuspage: only unresolved major/critical incidents', () => {
  const r = co.parseStatuspage(statuspage([
    { id: 'a', name: 'Minor thing', status: 'investigating', impact: 'minor', resolved_at: null },
    { id: 'b', name: 'Big outage', status: 'identified', impact: 'major', resolved_at: null },
    { id: 'c', name: 'Worse', status: 'monitoring', impact: 'critical', resolved_at: null },
    { id: 'd', name: 'Done', status: 'resolved', impact: 'critical', resolved_at: '2026-12-01T00:00:00Z' }
  ]));
  assert.deepStrictEqual(r.map((i) => i.key), ['b', 'c']);
});

test('Statuspage: a page with no incidents list is an error, not "all clear"', () => {
  assert.throws(() => co.parseStatuspage('{"status":{}}'));
  assert.throws(() => co.parseStatuspage('<html>'));
});

test('Google Cloud: ongoing high-severity incidents only', () => {
  const r = co.parseGoogleCloud(JSON.stringify([
    { id: 'x', begin: '2026-12-31T10:00:00+00:00', end: '2026-12-31T11:00:00+00:00', severity: 'high', external_desc: 'Old' },
    { id: 'y', begin: '2026-12-31T10:00:00+00:00', severity: 'medium', external_desc: 'Medium' },
    { id: 'z', begin: '2026-12-31T10:00:00+00:00', severity: 'high', external_desc: 'Multiple services down\nmore' },
    { id: 'n', begin: '2026-12-31T10:00:00+00:00', external_desc: 'No severity field' }
  ]));
  assert.deepStrictEqual(r, [{ key: 'z', name: 'Multiple services down', impact: 'major' }]);
  const o = co.parseGoogleCloud(JSON.stringify([{ id: 'o', begin: 'x', status_impact: 'SERVICE_OUTAGE', external_desc: 'Outage' }]));
  assert.deepStrictEqual(o.map((i) => i.key), ['o']);
});

test('Azure RSS: empty feed is all clear, items are incidents', () => {
  const head = '<?xml version="1.0"?><rss version="2.0"><channel><title>Azure Status</title>';
  assert.deepStrictEqual(co.parseAzureRss(head + '</channel></rss>'), []);
  const r = co.parseAzureRss(head + '<item><title><![CDATA[Storage &amp; VMs - East US]]></title><guid>g1</guid></item></channel></rss>');
  assert.deepStrictEqual(r, [{ key: 'g1', name: 'Storage & VMs - East US', impact: 'major' }]);
  assert.throws(() => co.parseAzureRss('<html>blocked</html>'));
});

test('status: first run is quiet, then new and resolved incidents post', () => {
  const s = S({ providers: ['cloudflare'] });
  const inc = (k) => [{ key: k, name: `Outage ${k}`, impact: 'major' }];
  let { state, messages } = co.stepStatus(null, { cloudflare: inc('old') }, s, 0);
  assert.deepStrictEqual(messages, []);
  ({ state, messages } = co.stepStatus(state, { cloudflare: [...inc('old'), ...inc('new')] }, s, 5 * MIN));
  assert.deepStrictEqual(messages, ['🌐 OUTAGE | Cloudflare | major | Outage new']);
  ({ state, messages } = co.stepStatus(state, { cloudflare: inc('old') }, s, 10 * MIN));
  assert.deepStrictEqual(messages, [], 'one missing read is not a recovery');
  ({ state, messages } = co.stepStatus(state, { cloudflare: inc('old') }, s, 15 * MIN));
  assert.deepStrictEqual(messages, ['✅ RESOLVED | Cloudflare | Outage new | after 10 min']);
});

test('status: a failed feed read never resolves an incident', () => {
  const s = S({ providers: ['github'] });
  let { state } = co.stepStatus(null, { github: [] }, s, 0);
  ({ state } = co.stepStatus(state, { github: [{ key: 'i', name: 'Down', impact: 'critical' }] }, s, MIN));
  for (let t = 2; t < 10; t++) {
    const r = co.stepStatus(state, { github: new Error('timeout') }, s, t * MIN);
    assert.deepStrictEqual(r.messages, []);
    state = r.state;
  }
  assert.ok(state.incidents['github:i']);
});

test('status: hourly cap holds extra messages for a later run', () => {
  const s = S({ providers: ['cloudflare'], maxPerHour: 2 });
  let { state } = co.stepStatus(null, { cloudflare: [] }, s, 0);
  const many = [1, 2, 3].map((n) => ({ key: `k${n}`, name: `N${n}`, impact: 'major' }));
  let r = co.stepStatus(state, { cloudflare: many }, s, MIN);
  assert.strictEqual(r.messages.length, 2);
  r = co.stepStatus(r.state, { cloudflare: many }, s, 2 * MIN);
  assert.strictEqual(r.messages.length, 0, 'cap still full');
  r = co.stepStatus(r.state, { cloudflare: many }, s, 62 * MIN);
  assert.deepStrictEqual(r.messages, ['🌐 OUTAGE | Cloudflare | major | N3']);
});

test('home: down only after 3 failed runs in a row, back after 2 good ones', () => {
  const s = H({ timeZone: 'America/New_York' });
  let { state, messages } = co.stepHome(null, 3, 3, s, 0);
  assert.deepStrictEqual(messages, []);
  const t0 = Date.UTC(2026, 11, 31, 19, 5);
  ({ state, messages } = co.stepHome(state, 0, 3, s, t0));
  ({ state, messages } = co.stepHome(state, 1, 3, s, t0 + 5 * MIN));
  assert.deepStrictEqual(messages, [], 'one probe answering means the connection is up');
  for (let i = 0; i < 3; i++) ({ state, messages } = co.stepHome(state, 0, 3, s, t0 + (10 + 5 * i) * MIN));
  assert.deepStrictEqual(messages, ['📡 INTERNET DOWN | base (AT&T) | since 2:15 PM | mesh still up']);
  ({ state, messages } = co.stepHome(state, 3, 3, s, t0 + 45 * MIN));
  assert.deepStrictEqual(messages, []);
  ({ state, messages } = co.stepHome(state, 3, 3, s, t0 + 50 * MIN));
  assert.deepStrictEqual(messages, ['✅ INTERNET BACK | base (AT&T) | down 40 min']);
});

test('settings: errors, MeshCore length and --instance folder', () => {
  assert.ok(co.loadMeshSettings(['--watch=status'], { CO_PROVIDERS: 'cloudflare,att' }).errors.some((e) => e.includes('att')));
  assert.ok(co.loadMeshSettings(['--watch=home'], { CO_HOME_PROBES: 'http://x' }).errors.length);
  assert.ok(co.loadMeshSettings(['--watch=home', '--instance=../x'], {}).errors.length);
  assert.ok(co.loadMeshSettings(['--watch=home'], { CO_MAX_PER_HOUR: '50' }).errors.length);
  assert.strictEqual(co.loadMeshSettings(['--watch=home'], { MESHCORE_SOURCE_ID: 'x' }).maxLen, 120);
  assert.strictEqual(co.loadMeshSettings(['--watch=home'], {}).maxLen, 200);
  assert.strictEqual(co.loadMeshSettings(['--watch=home', '--instance', 'mt'], { CO_DATA_DIR: '/data/co/' }).dataDir, '/data/co_mt');
});

test('messages fit the byte limit, emoji included', () => {
  const out = co.fitBytes('🌐 OUTAGE | ' + 'x'.repeat(300), 120);
  assert.ok(Buffer.byteLength(out, 'utf8') <= 120 && out.endsWith('…'));
  assert.ok(co.meshModeRequested(['--watch=home']) && !co.meshModeRequested([]));
});
