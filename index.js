#!/usr/bin/env node
// mm_meta:
//   name: Carrier Outage (Node Probe)
//   emoji: 📡
//   language: JavaScript
//   version: 1.3.0
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const SCRIPT = 'carrier-outage';
const STATE_PATH = path.join(__dirname, '.state.json');

function nowISO() {
  return new Date().toISOString();
}

function loadConfig() {
  const p = path.join(__dirname, 'config.json');
  if (!fs.existsSync(p)) {
    throw new Error('Missing config.json (copy config.example.json to config.json)');
  }
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function classifyError(err) {
  if (err && err.name === 'AbortError') return 'timeout';
  const code = err && err.cause && err.cause.code;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns';
  if (code === 'ECONNREFUSED') return 'refused';
  if (code === 'ECONNRESET' || code === 'EPIPE') return 'reset';
  if (typeof code === 'string' && (code.includes('CERT') || code.startsWith('ERR_TLS'))) return 'tls';
  return 'network';
}

async function probeUrl(url, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  const start = Date.now();
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    const ms = Date.now() - start;
    return r.ok ? { ok: true, ms, error: null } : { ok: false, ms, error: 'http_error' };
  } catch (err) {
    return { ok: false, ms: Date.now() - start, error: classifyError(err) };
  } finally {
    clearTimeout(t);
  }
}

function normalizeTargets(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((t) => (typeof t === 'string' ? { name: t, url: t } : { name: t.name || t.url, url: t.url }))
    .filter((t) => t.url);
}

// Best-effort local flood/anomaly signal: counts established TCP connections
// via `ss` (Linux only) and compares against a rolling baseline persisted
// between runs. Returns null wherever `ss` isn't available (non-Linux hosts,
// containers without iproute2, etc.) rather than guessing.
function countEstablishedConnections() {
  try {
    const out = execFileSync('ss', ['-Htn', 'state', 'established'], { timeout: 3000, encoding: 'utf8' });
    return out.split('\n').filter((l) => l.trim().length > 0).length;
  } catch {
    return null;
  }
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function saveState(state) {
  try {
    fs.writeFileSync(STATE_PATH, JSON.stringify(state));
  } catch {
    // best-effort; a missed baseline update just means the next run compares
    // against a slightly stale EMA, not a correctness problem
  }
}

function checkLocalAnomaly(cfg) {
  const laCfg = cfg.localAnomaly || {};
  if (laCfg.enabled === false) return null;

  const count = countEstablishedConnections();
  if (count === null) return null;

  const minConnections = typeof laCfg.minConnections === 'number' ? laCfg.minConnections : 20;
  const ratioThreshold = typeof laCfg.ratio === 'number' ? laCfg.ratio : 3;
  const alpha = typeof laCfg.emaAlpha === 'number' ? laCfg.emaAlpha : 0.3;

  const state = loadState();
  const baseline = typeof state.connBaselineEma === 'number' ? state.connBaselineEma : count;
  const ratio = baseline > 0 ? count / baseline : 1;
  const suspected = count >= minConnections && ratio >= ratioThreshold;

  // Don't fold a suspected flood into the baseline — otherwise a sustained
  // attack would slowly become the new "normal" and stop triggering.
  state.connBaselineEma = suspected ? baseline : baseline * (1 - alpha) + count * alpha;
  saveState(state);

  return {
    connEstablished: count,
    baseline: Math.round(baseline),
    ratio: Math.round(ratio * 100) / 100,
    suspected
  };
}

// ---------------------------------------------------------------------------
// MeshMonitor alerts (Timer Trigger mode)
//
// `node index.js --watch=status` posts outages that big internet services
// (Cloudflare, GitHub, Google Cloud, Microsoft Azure) announce on their
// official status pages. `node index.js --watch=home` posts when this host's
// own internet connection goes down and when it comes back. Both print the
// {"responses": [...]} JSON a MeshMonitor Timer Trigger sends to the mesh.
// They need no config.json and no packages; settings come from CO_* env vars
// (MeshMonitor Script Secrets).
// ---------------------------------------------------------------------------

const MESH_DEFAULTS = {
  providers: ['cloudflare', 'github', 'gcp', 'azure'],
  homeProbes: [
    'https://www.google.com/generate_204',
    'https://www.cloudflare.com/cdn-cgi/trace',
    'https://www.apple.com/library/test/success.html'
  ],
  failRuns: 3,
  okRuns: 2,
  maxPerHour: 4,
  maxLen: 200,
  meshcoreMaxLen: 120,
  timeoutMs: 10000
};

// Status feeds. Each parser returns a list of active incidents as
// { key, name, impact } with impact "major" or "critical"; anything smaller
// is left out so routine minor incidents stay off the mesh.
const STATUS_FEEDS = {
  cloudflare: { label: 'Cloudflare', url: 'https://www.cloudflarestatus.com/api/v2/summary.json', parse: parseStatuspage },
  github: { label: 'GitHub', url: 'https://www.githubstatus.com/api/v2/summary.json', parse: parseStatuspage },
  gcp: { label: 'Google Cloud', url: 'https://status.cloud.google.com/incidents.json', parse: parseGoogleCloud },
  azure: { label: 'Azure', url: 'https://azure.status.microsoft/en-us/status/feed/', parse: parseAzureRss }
};

const MAJOR_IMPACTS = new Set(['major', 'critical']);

function parseStatuspage(text) {
  const data = JSON.parse(text);
  if (!data || !Array.isArray(data.incidents)) throw new Error('no incidents list');
  return data.incidents
    .filter((i) => i && !i.resolved_at && i.status !== 'resolved' && i.status !== 'postmortem')
    .filter((i) => MAJOR_IMPACTS.has(String(i.impact || '').toLowerCase()))
    .map((i) => ({ key: String(i.id), name: String(i.name || 'incident'), impact: String(i.impact).toLowerCase() }));
}

// Google Cloud lists past incidents too; an incident with no `end` is ongoing.
// Only a "high" severity or a SERVICE_OUTAGE impact counts as a major outage.
// An incident with neither field is left out, so a format change goes quiet
// rather than posting every small incident.
function parseGoogleCloud(text) {
  const data = JSON.parse(text);
  if (!Array.isArray(data)) throw new Error('not an incident array');
  return data
    .filter((i) => i && !i.end)
    .filter((i) => String(i.severity || '').toLowerCase() === 'high' ||
      String(i.status_impact || '').toUpperCase() === 'SERVICE_OUTAGE')
    .map((i) => ({
      key: String(i.id),
      name: String(i.external_desc || i.service_name || 'incident').split('\n')[0],
      impact: 'major'
    }));
}

// The Azure status feed only lists active, widespread incidents.
function parseAzureRss(text) {
  if (!/<rss[\s>]/i.test(text) || !/<channel[\s>]/i.test(text)) throw new Error('not an RSS feed');
  const items = [];
  const re = /<item[\s>][\s\S]*?<\/item>/gi;
  let m;
  while ((m = re.exec(text))) {
    const block = m[0];
    const tag = (t) => {
      const r = new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`, 'i').exec(block);
      return r ? decodeXml(r[1].replace(/^<!\[CDATA\[|\]\]>$/g, '')).trim() : '';
    };
    const name = tag('title') || 'incident';
    items.push({ key: tag('guid') || tag('link') || name, name, impact: 'major' });
  }
  return items;
}

function decodeXml(s) {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
}

// --- arguments and settings ------------------------------------------------

function argValue(argv, name) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith(`--${name}=`)) return argv[i].slice(name.length + 3).trim();
    if (argv[i] === `--${name}` && i + 1 < argv.length) return argv[i + 1].trim();
  }
  return null;
}

function intEnv(env, name, def, min, max, errors) {
  const raw = (env[name] || '').trim();
  if (!raw) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    errors.push(`${name} must be a whole number from ${min} to ${max}`);
    return def;
  }
  return n;
}

function listEnv(env, name) {
  return (env[name] || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function loadMeshSettings(argv, env) {
  const errors = [];
  const watch = (argValue(argv, 'watch') || '').toLowerCase();
  if (watch !== 'status' && watch !== 'home') errors.push('--watch must be "status" or "home"');

  const instance = argValue(argv, 'instance') || '';
  if (instance && !/^[A-Za-z0-9_-]{1,32}$/.test(instance)) {
    errors.push('--instance must be 1-32 letters, digits, - or _');
  }

  const providers = listEnv(env, 'CO_PROVIDERS').map((p) => p.toLowerCase());
  const unknown = providers.filter((p) => !STATUS_FEEDS[p]);
  if (unknown.length) errors.push(`CO_PROVIDERS: unknown ${unknown.join(', ')} (known: ${Object.keys(STATUS_FEEDS).join(', ')})`);

  const homeProbes = listEnv(env, 'CO_HOME_PROBES');
  const badProbe = homeProbes.find((u) => !/^https:\/\//i.test(u));
  if (badProbe) errors.push(`CO_HOME_PROBES: ${badProbe} is not an https:// address`);

  const onMeshCore = Boolean(env.MESHCORE_SOURCE_ID);
  const baseDir = (env.CO_DATA_DIR || '').trim() || path.join(__dirname, 'carrier_outage_data');
  const s = {
    watch,
    providers: providers.length ? providers : MESH_DEFAULTS.providers,
    homeProbes: homeProbes.length ? homeProbes : MESH_DEFAULTS.homeProbes,
    homeLabel: (env.CO_HOME_LABEL || '').trim().slice(0, 24),
    failRuns: intEnv(env, 'CO_FAIL_RUNS', MESH_DEFAULTS.failRuns, 1, 20, errors),
    okRuns: intEnv(env, 'CO_OK_RUNS', MESH_DEFAULTS.okRuns, 1, 20, errors),
    maxPerHour: intEnv(env, 'CO_MAX_PER_HOUR', MESH_DEFAULTS.maxPerHour, 1, 12, errors),
    maxLen: intEnv(env, 'CO_MAX_LEN', onMeshCore ? MESH_DEFAULTS.meshcoreMaxLen : MESH_DEFAULTS.maxLen, 60, 200, errors),
    timeoutMs: intEnv(env, 'CO_TIMEOUT_MS', MESH_DEFAULTS.timeoutMs, 1000, 30000, errors),
    timeZone: (env.CO_TIMEZONE || '').trim() || undefined,
    dataDir: instance ? `${baseDir.replace(/[\\/]+$/, '')}_${instance}` : baseDir,
    errors
  };
  if (s.timeZone) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: s.timeZone }); } catch { errors.push(`CO_TIMEZONE: unknown time zone ${s.timeZone}`); s.timeZone = undefined; }
  }
  return s;
}

// --- state -----------------------------------------------------------------

function statePath(s) {
  return path.join(s.dataDir, `${s.watch}_state.json`);
}

function loadMeshState(s) {
  try {
    return JSON.parse(fs.readFileSync(statePath(s), 'utf8'));
  } catch {
    return null;
  }
}

function saveMeshState(s, state) {
  fs.mkdirSync(s.dataDir, { recursive: true });
  const tmp = `${statePath(s)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
  fs.renameSync(tmp, statePath(s));
}

// --- message helpers ---------------------------------------------------------

function fitBytes(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const chars = Array.from(text);
  while (chars.length && Buffer.byteLength(chars.join('') + '…', 'utf8') > maxBytes) chars.pop();
  return chars.join('').trimEnd() + '…';
}

function clock(ms, timeZone) {
  return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone });
}

function duration(ms) {
  const min = Math.max(1, Math.round(ms / 60000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

// Applies the hourly cap. Messages that don't fit stay queued in the state
// and go out on a later run, oldest first.
function takeWithinCap(state, queued, s, now) {
  state.sentAt = (state.sentAt || []).filter((t) => now - t < 3600000);
  const room = Math.max(0, s.maxPerHour - state.sentAt.length);
  const out = queued.slice(0, room);
  for (let i = 0; i < out.length; i++) state.sentAt.push(now);
  state.queue = queued.slice(room).slice(-20);
  return out.map((m) => fitBytes(m, s.maxLen));
}

// --- fetching ----------------------------------------------------------------

async function fetchText(url, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'error',
      headers: { 'User-Agent': 'meshmonitor-carrier-outage', Accept: 'application/json, application/rss+xml, text/xml' }
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 8 * 1024 * 1024) throw new Error('response too large');
    return buf.toString('utf8');
  } finally {
    clearTimeout(t);
  }
}

// --- watch: status pages ---------------------------------------------------

// `fetched` maps provider -> incident list, or an Error when that feed could
// not be read. A failed read never resolves anything: the previous incidents
// for that provider are kept until a good read says otherwise.
function stepStatus(state, fetched, s, now) {
  const first = !state;
  state = state || {};
  state.incidents = state.incidents || {};
  state.misses = state.misses || {};
  const queued = (state.queue || []).slice();

  for (const p of s.providers) {
    const feed = STATUS_FEEDS[p];
    const result = fetched[p];
    if (!result || result instanceof Error) continue;
    const activeKeys = new Set();
    for (const inc of result) {
      const key = `${p}:${inc.key}`;
      activeKeys.add(key);
      delete state.misses[key];
      if (!state.incidents[key]) {
        state.incidents[key] = { provider: p, name: inc.name, since: now };
        if (!first) queued.push(`🌐 OUTAGE | ${feed.label} | ${inc.impact} | ${inc.name}`);
      }
    }
    // An incident must be missing from two good reads in a row before it is
    // called resolved, so one odd feed response doesn't post a false recovery.
    for (const key of Object.keys(state.incidents)) {
      if (state.incidents[key].provider !== p || activeKeys.has(key)) continue;
      state.misses[key] = (state.misses[key] || 0) + 1;
      if (state.misses[key] >= 2) {
        const inc = state.incidents[key];
        delete state.incidents[key];
        delete state.misses[key];
        if (!first) queued.push(`✅ RESOLVED | ${feed.label} | ${inc.name} | after ${duration(now - inc.since)}`);
      }
    }
  }
  const messages = first ? [] : takeWithinCap(state, queued, s, now);
  if (first) state.queue = [];
  return { state, messages };
}

// --- watch: this host's own internet ------------------------------------------

// `okCount`/`total` is this run's probe result. The connection counts as down
// only when every probe fails, and the state changes only after `failRuns`
// (down) or `okRuns` (up) runs in a row agree.
function stepHome(state, okCount, total, s, now) {
  const first = !state;
  state = state || { status: 'up', streak: 0 };
  const queued = (state.queue || []).slice();
  const runDown = total > 0 && okCount === 0;
  const who = s.homeLabel ? ` (${s.homeLabel})` : '';

  if (state.status === 'up') {
    state.streak = runDown ? (state.streak || 0) + 1 : 0;
    if (runDown && state.streak === 1) state.firstFail = now;
    if (state.streak >= s.failRuns) {
      state.status = 'down';
      state.since = state.firstFail || now;
      state.streak = 0;
      if (!first) queued.push(`📡 INTERNET DOWN | base${who} | since ${clock(state.since, s.timeZone)} | mesh still up`);
    }
  } else {
    state.streak = runDown ? 0 : (state.streak || 0) + 1;
    if (state.streak >= s.okRuns) {
      queued.push(`✅ INTERNET BACK | base${who} | down ${duration(now - state.since)}`);
      state.status = 'up';
      state.streak = 0;
      delete state.since;
      delete state.firstFail;
    }
  }
  const messages = first ? [] : takeWithinCap(state, queued, s, now);
  if (first) state.queue = [];
  return { state, messages };
}

async function probeOk(url, timeoutMs) {
  try {
    await fetchText(url, timeoutMs);
    return true;
  } catch {
    return false;
  }
}

async function runMeshMode(argv, env) {
  const s = loadMeshSettings(argv, env);
  if (s.errors.length) {
    console.error(`[${SCRIPT}] ${s.errors.join('; ')}`);
    process.exitCode = 2;
    return;
  }
  const now = Date.now();
  const dryRun = argv.includes('--dry-run');
  let step;
  if (s.watch === 'status') {
    const fetched = {};
    await Promise.all(s.providers.map(async (p) => {
      try {
        fetched[p] = STATUS_FEEDS[p].parse(await fetchText(STATUS_FEEDS[p].url, s.timeoutMs));
      } catch (err) {
        fetched[p] = err instanceof Error ? err : new Error(String(err));
        console.error(`[${SCRIPT}] ${p}: ${fetched[p].message}`);
      }
    }));
    if (dryRun) {
      // Show what is active right now; read and write no state.
      console.log(JSON.stringify({ responses: s.providers.map((p) => {
        const r = fetched[p];
        if (r instanceof Error) return `${STATUS_FEEDS[p].label}: feed error (${r.message})`;
        return `${STATUS_FEEDS[p].label}: ${r.length ? r.map((i) => `${i.impact} ${i.name}`).join('; ') : 'no major outage'}`;
      }).map((m) => fitBytes(m, s.maxLen)) }));
      return;
    }
    step = stepStatus(loadMeshState(s), fetched, s, now);
  } else {
    const results = await Promise.all(s.homeProbes.map((u) => probeOk(u, s.timeoutMs)));
    if (dryRun) {
      console.log(JSON.stringify({ response: `Internet check: ${results.filter(Boolean).length}/${results.length} test sites answered` }));
      return;
    }
    step = stepHome(loadMeshState(s), results.filter(Boolean).length, results.length, s, now);
  }
  saveMeshState(s, step.state);
  // An empty response tells MeshMonitor there is nothing to send this run.
  console.log(JSON.stringify(step.messages.length ? { responses: step.messages } : { response: '' }));
}

function meshModeRequested(argv) {
  return argv.some((a) => a === '--watch' || a.startsWith('--watch='));
}

// ---------------------------------------------------------------------------
// Probe mode (config.json, optional MQTT for aggregator.js)
// ---------------------------------------------------------------------------

async function runProbeMode() {
  const cfg = loadConfig();
  const node = cfg.node || {};
  const mqttCfg = cfg.mqtt || {};
  const timeoutMs = cfg.timeoutMs || 7000;

  if (!node.nodeId) throw new Error('config.node.nodeId is required');
  if (!node.providerHint) throw new Error('config.node.providerHint is required');

  const probes = Array.isArray(cfg.controlProbes) ? cfg.controlProbes : [];
  const controlResults = [];
  for (const url of probes) {
    controlResults.push(await probeUrl(url, timeoutMs));
  }

  const passed = controlResults.filter((r) => r.ok).length;
  const errorCounts = { timeout: 0, dns: 0, refused: 0, reset: 0, tls: 0, http_error: 0, network: 0 };
  for (const r of controlResults) {
    if (!r.ok && r.error) errorCounts[r.error] = (errorCounts[r.error] || 0) + 1;
  }

  let controlOk = true;
  if (probes.length > 0) {
    const required = Math.max(1, Math.ceil(probes.length * 0.67));
    controlOk = passed >= required;
  }

  const localAnomaly = checkLocalAnomaly(cfg);

  const localMsg = {
    type: 'node_local_status',
    nodeId: node.nodeId,
    providerHint: node.providerHint,
    state: node.state || null,
    region: node.region || null,
    regionWeight: typeof node.regionWeight === 'number' ? node.regionWeight : 1.0,
    controlOk,
    control: {
      passed,
      total: probes.length,
      timeoutCount: errorCounts.timeout,
      dnsCount: errorCounts.dns,
      refusedCount: errorCounts.refused,
      otherErrorCount: errorCounts.reset + errorCounts.tls + errorCounts.http_error + errorCounts.network
    },
    localAnomaly,
    ts: nowISO()
  };

  // Target probes are independent of control probes: control probes answer
  // "is my own connection OK", target probes answer "is this other specific
  // thing reachable" (a third-party server/service you want to watch for
  // outages or attacks, not a known-good anchor for your own connectivity).
  const targets = normalizeTargets(cfg.targetProbes);
  let targetMsg = null;
  if (targets.length > 0) {
    const results = [];
    for (const t of targets) {
      const r = await probeUrl(t.url, timeoutMs);
      results.push({ name: t.name, ok: r.ok, ms: r.ms, error: r.error });
    }
    targetMsg = {
      type: 'target_status',
      nodeId: node.nodeId,
      providerHint: node.providerHint,
      controlOk,
      targets: results,
      ts: nowISO()
    };
  }

  function printMessages(emitJson) {
    if (emitJson) {
      console.log(JSON.stringify(localMsg));
      if (targetMsg) console.log(JSON.stringify(targetMsg));
    } else {
      console.log(JSON.stringify(localMsg, null, 2));
      if (targetMsg) console.log(JSON.stringify(targetMsg, null, 2));
    }
  }

  // If MQTT is disabled, emit JSON (optional) and exit cleanly
  if (!mqttCfg.enabled) {
    printMessages(cfg.emitJson);
    process.exit(0);
  }

  let mqtt;
  try {
    mqtt = require('mqtt');
  } catch {
    console.warn(`[${SCRIPT}] mqtt.enabled is true but the "mqtt" package is not installed; run "npm install mqtt". Continuing without MQTT output.`);
    printMessages(cfg.emitJson);
    process.exit(0);
  }

  const presenceTopic = `${mqttCfg.presenceBaseTopic}/${node.nodeId}`;
  const localTopic = `${mqttCfg.localBaseTopic}/${node.nodeId}`;
  const targetTopic = targetMsg ? `${mqttCfg.targetBaseTopic}/${node.nodeId}` : null;

  const client = mqtt.connect(mqttCfg.url, {
    clientId: mqttCfg.clientId,
    will: mqttCfg.lwt ? {
      topic: presenceTopic,
      payload: JSON.stringify({
        type: 'node_presence',
        nodeId: node.nodeId,
        presence: 'OFFLINE',
        ts: nowISO()
      }),
      retain: true
    } : undefined
  });

  client.on('connect', () => {
    let pending = targetMsg ? 3 : 2;
    const done = () => {
      if (--pending === 0) {
        if (cfg.emitJson) {
          console.log(JSON.stringify(localMsg));
          if (targetMsg) console.log(JSON.stringify(targetMsg));
        }
        client.end();
      }
    };

    client.publish(
      presenceTopic,
      JSON.stringify({
        type: 'node_presence',
        nodeId: node.nodeId,
        presence: 'ONLINE',
        providerHint: node.providerHint,
        state: node.state || null,
        region: node.region || null,
        regionWeight: typeof node.regionWeight === 'number' ? node.regionWeight : 1.0,
        ts: nowISO()
      }),
      { retain: true },
      done
    );

    client.publish(localTopic, JSON.stringify(localMsg), { retain: true }, done);

    if (targetMsg) {
      client.publish(targetTopic, JSON.stringify(targetMsg), { retain: true }, done);
    }
  });

  client.on('error', (err) => {
    console.error(`[${SCRIPT}] MQTT error`, err);
    try { client.end(true); } catch {}
    process.exit(1);
  });
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const run = meshModeRequested(argv) ? runMeshMode(argv, process.env) : runProbeMode();
  run.catch((err) => {
    console.error(`[${SCRIPT}] error`, err);
    process.exit(1);
  });
} else {
  module.exports = {
    STATUS_FEEDS, parseStatuspage, parseGoogleCloud, parseAzureRss, loadMeshSettings,
    stepStatus, stepHome, fitBytes, meshModeRequested
  };
}
