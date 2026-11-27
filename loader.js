#!/usr/bin/env node
'use strict';
// ============================================================================
// Better Bot Maker - thin loader (headless edition).
// Proprietary software - All rights reserved. Free to use as distributed; no copying,
// modification, redistribution or reverse engineering of the downloaded app. See LICENSE.
//
// This file contains NO Better Bot Maker app code. On every start it:
//   1. drops root (lib/privdrop.js) before touching the network or the disk;
//   2. asks the Better Bot Maker backend (pinned hosts only) which headless release is
//      current for this CPU (linux-x64 / linux-arm64), optionally with a revocable
//      per-install token (claim gate, off unless the backend turns it on);
//   3. downloads a NEWER release into <data>/.bbm-loader/bundles, and keeps it only if its
//      sha256 matches AND its Ed25519 signature verifies against the PINNED public key below
//      over "bbm-update:v2:headless-<target>:<version>:<sha256>" (version + target bound, so an
//      old or other-arch build can't be relabelled). Downgrades are refused (highest version
//      seen is remembered). Any failure keeps the last good release;
//   4. RE-VERIFIES the stored bundle (hash + signature) on EVERY start and unpacks it fresh
//      into an empty scratch dir (so nothing written into the data volume between runs can
//      change the code that runs), then runs <scratch>/headless/server.js as a child with the
//      same env/args and forwards signals;
//   5. app exit code 75 ("Update now" in the web panel) -> back to step 2, then restart.
//      A just-installed version that crashes within 90 s is marked bad and the previous
//      verified version is started instead.
// Commands:  node loader.js            run the server (default)
//            node loader.js cli ...    run the app's `bbm` command line on the current version
//            node loader.js self-test  check the pinned key + this platform, then exit
// Env:  BBM_DATA_DIR (default /data), BBM_CLAIM_CODE (only if the owner requires claims),
//       BBM_LOADER_OFFLINE=1 (never contact the backend; run the last good version),
//       BBM_LOADER_ALLOW_DOWNGRADE=1 (accept an older signed version, e.g. after a rollback),
//       BBM_RUN_UID/BBM_RUN_GID, BBM_ALLOW_ROOT=1, plus everything the app itself reads.
// ============================================================================

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn: realSpawn } = require('child_process');
const tarball = require('./lib/tarball');
const { dropRoot } = require('./lib/privdrop');

const LOADER_VERSION = '1.0.0';
// Same Ed25519 public key as the app's own updater (electron/update-signing-pubkey.pem).
// The private key never leaves the publisher's offline machine. Test-checked to match.
const PINNED_PUBLIC_KEY_PEM = [
    '-----BEGIN PUBLIC KEY-----',
    'MCowBQYDK2VwAyEAhYCKR/IMZCad/TlkHgpyrVj7BQuIr5+nqqHbqj7x4Ok=',
    '-----END PUBLIC KEY-----',
].join('\n');
const ORIGINS = ['https://cdn.make-a-bot.app', 'https://cdn.zgnet.xyz']; // exact; no redirects followed
const CHANNEL_PATH = '/api/bbm/headless';
const CLAIM_PATH = '/api/bbm/headless/claim';
const DOWNLOAD_PATH_RE = /^\/api\/bbm\/headless\/download\/(linux-(?:x64|arm64))\/(\d{1,5}\.\d{1,5}\.\d{1,5})$/;
const BOUND_PREFIX = 'bbm-update:v2';
const TARGETS = ['linux-x64', 'linux-arm64'];
const RESTART_EXIT_CODE = 75;
const MAX_CHANNEL_BYTES = 64 * 1024;
const MAX_BUNDLE_BYTES = 250 * 1024 * 1024;
const CHANNEL_TIMEOUT_MS = 15000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 60000;
const DOWNLOAD_TOTAL_TIMEOUT_MS = 10 * 60 * 1000; // hard cap on one download, besides the idle timeout
const CRASH_WINDOW_MS = 90 * 1000;
const CRASHES_TO_MARK_BAD = 2;               // one early crash may be a fluke (OOM, port still held); two are not
const BAD_MARK_TTL_MS = 6 * 60 * 60 * 1000;  // a bad mark expires so a flaky release gets another chance
const CRASH_RETRY_DELAY_MS = 5000;
const FATAL_DELAY_MS = 30 * 1000; // don't let a restart policy hammer the backend
const SEMVER_RE = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/;
const HEX64 = /^[0-9a-f]{64}$/;
const INSTALL_ID_RE = /^[0-9a-f]{32}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

const log = (m) => console.log(`[bbm-loader] ${m}`);

// ---------------------------------------------------------------- pure helpers
function parseSemver(v) { const m = typeof v === 'string' ? v.match(SEMVER_RE) : null; return m ? [+m[1], +m[2], +m[3]] : null; }
function semverGt(a, b) {
    const pa = parseSemver(a), pb = parseSemver(b);
    if (!pa || !pb) return false;
    for (let i = 0; i < 3; i++) { if (pa[i] !== pb[i]) return pa[i] > pb[i]; }
    return false;
}
function currentTarget(platform = process.platform, arch = process.arch) {
    const t = `${platform}-${arch}`;
    return TARGETS.includes(t) ? t : null;
}
function boundMessage(target, version, sha256Hex) {
    if (!TARGETS.includes(target) || !parseSemver(version) || !HEX64.test(String(sha256Hex))) return null;
    return `${BOUND_PREFIX}:headless-${target}:${version}:${sha256Hex}`;
}
function loadPublicKey(pem = PINNED_PUBLIC_KEY_PEM) {
    const key = crypto.createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('pinned key is not Ed25519');
    return key;
}
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// The ONE trust check. bytes = the whole bundle. Returns { ok:true, sha256 } | { ok:false, error }.
function verifyBundle({ bytes, target, version, expectedSha256, signatureV2, publicKey }) {
    try {
        if (!Buffer.isBuffer(bytes) || !bytes.length) return { ok: false, error: 'empty bundle' };
        const actual = sha256(bytes);
        if (typeof expectedSha256 !== 'string' || actual !== expectedSha256.trim().toLowerCase()) return { ok: false, error: 'sha256 mismatch' };
        const msg = boundMessage(target, version, actual);
        if (!msg) return { ok: false, error: 'bad target/version' };
        if (typeof signatureV2 !== 'string' || !signatureV2.trim()) return { ok: false, error: 'unsigned bundle' };
        const sig = Buffer.from(signatureV2.trim(), 'base64');
        if (sig.length !== 64) return { ok: false, error: 'malformed signature' };
        if (!crypto.verify(null, Buffer.from(msg, 'utf8'), publicKey, sig)) return { ok: false, error: 'signature does not verify' };
        return { ok: true, sha256: actual };
    } catch (e) {
        return { ok: false, error: 'verification error: ' + ((e && e.message) || e) };
    }
}

// Channel JSON -> { version, target, sha256, size, signatureV2, downloadPath } for this target, or null.
function pickArtifact(channel, target) {
    if (!channel || typeof channel !== 'object') return null;
    const version = channel.latestVersion;
    const a = channel.artifacts && typeof channel.artifacts === 'object' ? channel.artifacts[target] : null;
    if (!parseSemver(version) || !a || typeof a !== 'object') return null;
    const dl = typeof a.downloadPath === 'string' ? a.downloadPath : '';
    const m = dl.match(DOWNLOAD_PATH_RE);
    if (!m || m[1] !== target || m[2] !== version) return null;
    if (typeof a.sha256 !== 'string' || !HEX64.test(a.sha256)) return null;
    if (typeof a.signatureV2 !== 'string' || !a.signatureV2) return null;
    const size = Number.isSafeInteger(a.size) && a.size > 0 && a.size <= MAX_BUNDLE_BYTES ? a.size : null;
    return { version, target, sha256: a.sha256, size, signatureV2: a.signatureV2, downloadPath: dl };
}

// What to do with an offered artifact given the local state. -> { action:'install'|'none'|'refuse', reason }
// currentOk: false when the stored bundle for state.current failed verify+unpack (then it is re-downloaded).
function decide(art, state, { allowDowngrade = false, currentOk = true } = {}) {
    if (!art) return { action: 'none', reason: 'no release for this platform' };
    if (Array.isArray(state.bad) && state.bad.includes(art.version)) return { action: 'none', reason: `v${art.version} is marked bad here (crashed on start)` };
    if (state.highest && semverGt(state.highest, art.version) && !allowDowngrade) {
        return { action: 'refuse', reason: `v${art.version} is older than v${state.highest} (downgrade refused; BBM_LOADER_ALLOW_DOWNGRADE=1 to allow)` };
    }
    if (state.current === art.version) {
        if (currentOk) return { action: 'none', reason: 'up to date' };
        return { action: 'install', reason: `re-downloading v${art.version} (the stored copy is missing or failed verification)` };
    }
    return { action: 'install', reason: state.current ? `v${state.current} -> v${art.version}` : `first install v${art.version}` };
}

// ------------------------------------------------------------------ disk state
function layout(dataDir) {
    const root = path.join(dataDir, '.bbm-loader');
    return { root, state: path.join(root, 'state.json'), install: path.join(root, 'install.json'), bundles: path.join(root, 'bundles'), run: path.join(root, 'run') };
}
function readJson(file, fallback) { try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return v && typeof v === 'object' ? v : fallback; } catch { return fallback; } }
function writeJsonAtomic(file, value, mode = 0o600) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode });
    fs.renameSync(tmp, file);
}
function readState(L) {
    const s = readJson(L.state, {});
    return {
        current: parseSemver(s.current) ? s.current : null,
        previous: parseSemver(s.previous) ? s.previous : null,
        highest: parseSemver(s.highest) ? s.highest : null,
        bad: Array.isArray(s.bad) ? s.bad.filter((v) => parseSemver(v)).slice(-20) : [],
        badAt: cleanMap(s.badAt),
        crashes: cleanMap(s.crashes),
        fresh: parseSemver(s.fresh) ? s.fresh : null,
    };
}
function cleanMap(m) {
    const out = {};
    if (m && typeof m === 'object') for (const k of Object.keys(m)) if (parseSemver(k) && Number.isFinite(m[k])) out[k] = m[k];
    return out;
}
// Persist every state field (one place, so none is dropped by a partial write).
function saveState(L, st) {
    writeJsonAtomic(L.state, { current: st.current, previous: st.previous, highest: st.highest, bad: st.bad, badAt: st.badAt || {}, crashes: st.crashes || {}, fresh: st.fresh || null });
}
// Drop bad marks older than BAD_MARK_TTL_MS (a mark with no timestamp is stamped now, so it also expires).
function expireBad(st, nowMs) {
    const badAt = { ...(st.badAt || {}) };
    const bad = [];
    for (const v of st.bad) {
        if (!Number.isFinite(badAt[v])) badAt[v] = nowMs;
        if (nowMs - badAt[v] < BAD_MARK_TTL_MS) bad.push(v); else delete badAt[v];
    }
    return { ...st, bad, badAt };
}
function readInstall(L) {
    const i = readJson(L.install, {});
    let installId = typeof i.installId === 'string' && INSTALL_ID_RE.test(i.installId) ? i.installId : null;
    const token = typeof i.token === 'string' && TOKEN_RE.test(i.token) ? i.token : null;
    if (!installId) { installId = crypto.randomBytes(16).toString('hex'); writeJsonAtomic(L.install, { installId, token: null }); }
    return { installId, token };
}
const bundleFile = (L, version, target) => path.join(L.bundles, `bbm-headless-${version}-${target}.tgz`);
const sidecarFile = (L, version, target) => bundleFile(L, version, target) + '.json';
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ } }

// ------------------------------------------------------------------ network
// Minimal HTTPS client: exact origin from ORIGINS, no redirects, size + time caps.
function makeRequest({ httpsImpl = https } = {}) {
    return function request({ origin, pathname, method = 'GET', headers = {}, body = null, maxBytes = MAX_CHANNEL_BYTES, toFile = null, timeoutMs = CHANNEL_TIMEOUT_MS, totalTimeoutMs = 0 }) {
        return new Promise((resolve, reject) => {
            if (!ORIGINS.includes(origin)) return reject(new Error('origin not allowed'));
            const u = new URL(pathname, origin);
            if (u.origin !== origin) return reject(new Error('origin not allowed'));
            const req = httpsImpl.request(u, { method, headers: { 'User-Agent': `bbm-loader/${LOADER_VERSION}`, Accept: 'application/json', ...headers }, timeout: timeoutMs }, (res) => {
                const status = res.statusCode;
                if (toFile && status === 200) {
                    const out = fs.createWriteStream(toFile, { mode: 0o600 });
                    let n = 0;
                    res.on('data', (c) => { n += c.length; if (n > maxBytes) { res.destroy(new Error('download too large')); } });
                    res.on('error', (e) => { out.destroy(); reject(e); });
                    out.on('error', reject);
                    res.pipe(out);
                    out.on('finish', () => resolve({ status, bytes: n }));
                    return;
                }
                const chunks = [];
                let n = 0;
                res.on('data', (c) => { n += c.length; if (n > MAX_CHANNEL_BYTES) res.destroy(new Error('response too large')); else chunks.push(c); });
                res.on('error', reject);
                res.on('end', () => resolve({ status, body: Buffer.concat(chunks) }));
            });
            req.on('timeout', () => req.destroy(new Error('timeout')));
            req.on('error', reject);
            if (totalTimeoutMs) {
                const t = setTimeout(() => { req.destroy(new Error('total download deadline exceeded')); }, totalTimeoutMs);
                if (t.unref) t.unref();
                req.on('close', () => clearTimeout(t));
            }
            if (body) req.end(body); else req.end();
        });
    };
}
const parseJsonBody = (r) => { try { return JSON.parse(r.body.toString('utf8')); } catch { return null; } };

function authHeaders(install, state) {
    const h = { 'X-BBM-Install': install.installId, 'X-BBM-Loader': LOADER_VERSION };
    if (state.current) h['X-BBM-Version'] = state.current;
    if (install.token) h.Authorization = `Bearer ${install.token}`;
    return h;
}

// GET the channel from the first origin that answers. -> { origin, status, json } ; throws when none answer.
async function fetchChannel(request, install, state) {
    let lastErr = null;
    for (const origin of ORIGINS) {
        try {
            const r = await request({ origin, pathname: CHANNEL_PATH, headers: authHeaders(install, state) });
            if (r.status >= 500) { lastErr = new Error('HTTP ' + r.status); continue; }
            return { origin, status: r.status, json: parseJsonBody(r) };
        } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('backend unreachable');
}

async function claimInstall(request, origin, L, install, code) {
    const body = JSON.stringify({ installId: install.installId, code: String(code).trim().slice(0, 64) });
    const r = await request({ origin, pathname: CLAIM_PATH, method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-BBM-Loader': LOADER_VERSION } });
    const j = parseJsonBody(r) || {};
    if (r.status !== 200 || typeof j.token !== 'string' || !TOKEN_RE.test(j.token)) throw new Error(`claim refused (${typeof j.error === 'string' ? j.error.slice(0, 80) : 'HTTP ' + r.status})`);
    writeJsonAtomic(L.install, { installId: install.installId, token: j.token });
    return { ...install, token: j.token };
}

// ------------------------------------------------------------------ install / run
// Download + verify + store. Never leaves an unverified file under a final name.
async function installArtifact({ request, origin, L, install, state, art, publicKey }) {
    fs.mkdirSync(L.bundles, { recursive: true, mode: 0o700 });
    const tmp = path.join(L.bundles, `.dl-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    try {
        const r = await request({ origin, pathname: art.downloadPath, headers: { ...authHeaders(install, state), Accept: 'application/octet-stream' }, toFile: tmp, maxBytes: art.size || MAX_BUNDLE_BYTES, timeoutMs: DOWNLOAD_IDLE_TIMEOUT_MS, totalTimeoutMs: DOWNLOAD_TOTAL_TIMEOUT_MS });
        if (r.status !== 200) throw new Error('download HTTP ' + r.status);
        const bytes = fs.readFileSync(tmp);
        if (art.size && bytes.length !== art.size) throw new Error('download size mismatch');
        const v = verifyBundle({ bytes, target: art.target, version: art.version, expectedSha256: art.sha256, signatureV2: art.signatureV2, publicKey });
        if (!v.ok) throw new Error('REFUSED: ' + v.error);
        fs.renameSync(tmp, bundleFile(L, art.version, art.target));
        writeJsonAtomic(sidecarFile(L, art.version, art.target), { version: art.version, target: art.target, sha256: v.sha256, signatureV2: art.signatureV2 }, 0o644);
        return { ok: true };
    } catch (e) {
        rmrf(tmp);
        return { ok: false, error: (e && e.message) || String(e) };
    }
}

function pruneBundles(L, keep) {
    let names = [];
    try { names = fs.readdirSync(L.bundles); } catch { return; }
    for (const n of names) {
        const m = n.match(/^bbm-headless-(\d+\.\d+\.\d+)-linux-(?:x64|arm64)\.tgz(?:\.json)?$/);
        if ((m && !keep.includes(m[1])) || n.startsWith('.dl-')) rmrf(path.join(L.bundles, n));
    }
}

// Re-verify the STORED bundle and unpack it into an empty dir. -> { ok, dir } | { ok:false, error }
function prepareRun({ L, version, target, publicKey, runDir }) {
    try {
        const meta = readJson(sidecarFile(L, version, target), null);
        if (!meta || meta.version !== version || meta.target !== target) return { ok: false, error: 'no stored bundle' };
        const bytes = fs.readFileSync(bundleFile(L, version, target));
        const v = verifyBundle({ bytes, target, version, expectedSha256: meta.sha256, signatureV2: meta.signatureV2, publicKey });
        if (!v.ok) return { ok: false, error: 'stored bundle REFUSED: ' + v.error };
        rmrf(runDir);
        tarball.extract(bytes, runDir);
        const pkg = readJson(path.join(runDir, 'package.json'), {});
        if (pkg.version !== version) { rmrf(runDir); return { ok: false, error: 'bundle version does not match its signature' }; }
        if (!fs.existsSync(path.join(runDir, 'headless', 'server.js'))) { rmrf(runDir); return { ok: false, error: 'bundle has no headless/server.js' }; }
        return { ok: true, dir: runDir };
    } catch (e) {
        rmrf(runDir);
        return { ok: false, error: (e && e.message) || String(e) };
    }
}

// One "check for a newer release" pass. Never throws; on any problem the state is unchanged.
async function updatePass({ request, L, state, install, target, publicKey, env = process.env, logf = log }) {
    if (String(env.BBM_LOADER_OFFLINE || '') === '1') { logf('offline mode: not contacting the backend'); return { state, install }; }
    let ch;
    try { ch = await fetchChannel(request, install, state); }
    catch (e) { logf(`backend unreachable (${(e && e.message) || e}) - keeping the last good version`); return { state, install }; }
    if (ch.status === 401 && ch.json && ch.json.error === 'claim_required') {
        const code = env.BBM_CLAIM_CODE;
        if (!code) { logf('this backend requires a claim code: set BBM_CLAIM_CODE - keeping the last good version'); return { state, install }; }
        try { install = await claimInstall(request, ch.origin, L, install, code); logf('install claimed'); }
        catch (e) { logf(`${e.message} - keeping the last good version`); return { state, install }; }
        try { ch = await fetchChannel(request, install, state); }
        catch (e) { logf(`backend unreachable (${(e && e.message) || e}) - keeping the last good version`); return { state, install }; }
    }
    if (ch.status === 403) { logf('this install was revoked by the publisher - no updates (keeping the last good version)'); return { state, install }; }
    if (ch.status !== 200 || !ch.json) { logf(`backend answered HTTP ${ch.status} - keeping the last good version`); return { state, install }; }
    const art = pickArtifact(ch.json, target);
    let currentOk = true;
    if (art && state.current === art.version) {
        const chk = path.join(L.root, `check-${process.pid}`);
        currentOk = prepareRun({ L, version: state.current, target, publicKey, runDir: chk }).ok;
        rmrf(chk);
    }
    const d = decide(art, state, { allowDowngrade: String(env.BBM_LOADER_ALLOW_DOWNGRADE || '') === '1', currentOk });
    if (d.action !== 'install') { if (d.action === 'refuse' || !state.current) logf(d.reason); return { state, install }; }
    logf(`downloading ${d.reason} (${target})`);
    const r = await installArtifact({ request, origin: ch.origin, L, install, state, art, publicKey });
    if (!r.ok) { logf(`update failed: ${r.error} - keeping the last good version`); return { state, install }; }
    const next = { ...state, previous: state.current === art.version ? state.previous : state.current, current: art.version, highest: state.highest && semverGt(state.highest, art.version) ? state.highest : art.version, fresh: art.version };
    saveState(L, next);
    pruneBundles(L, [next.current, next.previous].filter(Boolean));
    logf(`verified and installed v${art.version}`);
    return { state: next, install };
}

function childEnv(env, dataDir, version, install) {
    const e = { ...env, BBM_LOADER: '1', BBM_LOADER_VERSION: LOADER_VERSION, BBM_APP_VERSION: version, BBM_DATA_DIR: dataDir };
    delete e.BBM_CLAIM_CODE; delete e.BBM_LOADER_INSTALL_ID; delete e.BBM_LOADER_TOKEN;
    // So the app's "update available" check can authenticate to the headless channel like the loader does (never logged).
    if (install && install.installId) { e.BBM_LOADER_INSTALL_ID = install.installId; if (install.token) e.BBM_LOADER_TOKEN = install.token; }
    return e;
}

function resolveDataDir(env = process.env) {
    if (env.BBM_DATA_DIR && String(env.BBM_DATA_DIR).trim()) return path.resolve(String(env.BBM_DATA_DIR).trim());
    if (fs.existsSync('/data')) return '/data';
    return path.join(os.homedir(), '.local', 'share', 'bbm');
}
const inContainer = () => fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv');

// ------------------------------------------------------------------ main loop
async function runServer({ argv = [], env = process.env, request = makeRequest(), spawnImpl = realSpawn, publicKeyPem = PINNED_PUBLIC_KEY_PEM,
    proc = process, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), logf = log, fatalDelayMs = FATAL_DELAY_MS } = {}) {
    const target = currentTarget(proc.platform, proc.arch);
    if (!target) { logf(`unsupported platform ${proc.platform}-${proc.arch} (linux x64/arm64 only)`); return 1; }
    const publicKey = loadPublicKey(publicKeyPem);
    const dataDir = resolveDataDir(env);
    try { dropRoot({ dataDir, env, proc, log: logf }); }
    catch (e) { logf(`FATAL: refusing to run as root: ${e.message}`); return 1; }
    const L = layout(dataDir);
    fs.mkdirSync(L.root, { recursive: true, mode: 0o700 });
    let state = readState(L);
    let install = readInstall(L);
    const runEnvBase = { ...env };
    if (!runEnvBase.BBM_BIND && !inContainer()) runEnvBase.BBM_BIND = '127.0.0.1'; // bare host: loopback unless asked

    let stopping = false;
    let child = null;
    const forward = (sig) => { stopping = true; if (child) { try { child.kill(sig); } catch { /* gone */ } } };
    const handlers = {};
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) { handlers[sig] = () => forward(sig); proc.on(sig, handlers[sig]); }
    const cleanup = () => { for (const sig of Object.keys(handlers)) proc.removeListener(sig, handlers[sig]); };

    try {
        for (;;) {
            state = expireBad(state, now());
            ({ state, install } = await updatePass({ request, L, state, install, target, publicKey, env, logf }));
            if (stopping) return 0;
            // Pick a verified version: current, else previous.
            let prepared = null;
            for (const v of [state.current, state.previous].filter(Boolean)) {
                const p = prepareRun({ L, version: v, target, publicKey, runDir: L.run });
                if (p.ok) { prepared = { version: v, dir: p.dir }; break; }
                logf(`v${v}: ${p.error}`);
            }
            if (!prepared) {
                logf('FATAL: no verified Better Bot Maker release is available yet (check the network / claim code). Retrying after a restart.');
                await sleep(fatalDelayMs);
                return 1;
            }
            if (prepared.version !== state.current) {
                state = { ...state, current: prepared.version, previous: null };
                saveState(L, state);
            }
            logf(`starting Better Bot Maker v${prepared.version}`);
            const startedAt = now();
            // Survived the early-crash window: this version is proven, forget fresh/crash history. Runs from a timer
            // (covers docker stop / SIGKILL of the loader) and again at exit (covers fake clocks in tests).
            const markProven = () => {
                if (!(state.fresh === prepared.version || (state.crashes || {})[prepared.version])) return;
                const crashes = { ...(state.crashes || {}) }; delete crashes[prepared.version];
                state = { ...state, fresh: state.fresh === prepared.version ? null : state.fresh, crashes };
                saveState(L, state);
            };
            const provenTimer = setTimeout(() => { try { markProven(); } catch { /* next exit retries */ } }, CRASH_WINDOW_MS);
            if (provenTimer.unref) provenTimer.unref();
            child = spawnImpl(proc.execPath, [path.join(prepared.dir, 'headless', 'server.js'), ...argv],
                { stdio: 'inherit', env: childEnv(runEnvBase, dataDir, prepared.version, install), cwd: prepared.dir });
            const { code, signal } = await new Promise((resolve) => {
                child.on('error', (e) => { logf(`could not start: ${e.message}`); resolve({ code: 1, signal: null }); });
                child.on('exit', (c, s) => resolve({ code: c, signal: s }));
            });
            child = null;
            clearTimeout(provenTimer);
            const ranFor = now() - startedAt;
            if (ranFor >= CRASH_WINDOW_MS) markProven();
            if (stopping) return typeof code === 'number' ? code : 0;
            if (code === RESTART_EXIT_CODE) { logf('restart requested - checking for a newer verified release'); state = { ...state, fresh: null }; saveState(L, state); continue; }
            const crashed = code !== 0 && ranFor < CRASH_WINDOW_MS;
            if (crashed && state.fresh === prepared.version && state.previous) {
                const n = ((state.crashes || {})[prepared.version] || 0) + 1;
                if (n < CRASHES_TO_MARK_BAD) {
                    logf(`v${prepared.version} crashed on start (exit ${code}) - one more try before marking it bad`);
                    state = { ...state, crashes: { ...(state.crashes || {}), [prepared.version]: n } };
                    saveState(L, state);
                    await sleep(CRASH_RETRY_DELAY_MS);
                    if (stopping) return 0;
                    continue;
                }
                logf(`v${prepared.version} crashed on start twice (exit ${code}) - marking it bad and going back to v${state.previous}`);
                const crashes = { ...(state.crashes || {}) }; delete crashes[prepared.version];
                state = { ...state, current: state.previous, previous: null, fresh: null, crashes, bad: [...state.bad, prepared.version].slice(-20), badAt: { ...(state.badAt || {}), [prepared.version]: now() } };
                saveState(L, state);
                continue;
            }
            return typeof code === 'number' ? code : (signal ? 1 : 0);
        }
    } finally { cleanup(); }
}

// `bbm` command line against the CURRENT verified version (no network). Fresh scratch dir per call.
async function runCli({ argv = [], env = process.env, spawnImpl = realSpawn, publicKeyPem = PINNED_PUBLIC_KEY_PEM, proc = process, logf = log } = {}) {
    const target = currentTarget(proc.platform, proc.arch);
    if (!target) { logf('unsupported platform'); return 1; }
    const dataDir = resolveDataDir(env);
    try { dropRoot({ dataDir, env, proc, log: () => {} }); } catch (e) { logf(`FATAL: refusing to run as root: ${e.message}`); return 1; }
    const L = layout(dataDir);
    const state = readState(L);
    if (!state.current) { logf('no release installed yet - start the server once first'); return 1; }
    const dir = path.join(L.root, `cli-${proc.pid}`);
    const p = prepareRun({ L, version: state.current, target, publicKey: loadPublicKey(publicKeyPem), runDir: dir });
    if (!p.ok) { logf(p.error); return 1; }
    try {
        const child = spawnImpl(proc.execPath, [path.join(dir, 'bin', 'bbm.js'), ...argv], { stdio: 'inherit', env: childEnv(env, dataDir, state.current), cwd: dir });
        return await new Promise((resolve) => { child.on('error', () => resolve(1)); child.on('exit', (c) => resolve(typeof c === 'number' ? c : 1)); });
    } finally { rmrf(dir); }
}

// Node hosts let the user pick the Node version and the app runs on THAT node (proc.execPath).
// The app's dependencies need 18.17+; 18/19 are end-of-life and untested. -> { ok, msg|null }
function nodeCheck(v = process.versions.node) {
    const [maj, min] = String(v).split('.').map(Number);
    if (!(maj > 18 || (maj === 18 && min >= 17))) return { ok: false, msg: `Node.js ${v} is too old. Better Bot Maker needs Node.js 20 or newer (22 or 24 recommended): change the Node version in your host's settings.` };
    if (maj < 20) return { ok: true, msg: `WARNING: Node.js ${v} is end-of-life and not tested. Please switch to Node.js 22 or 24.` };
    return { ok: true, msg: null };
}

function selfTest() {
    loadPublicKey();
    const t = currentTarget();
    const n = nodeCheck();
    console.log(`bbm-loader ${LOADER_VERSION}: pinned key OK, target ${t || 'UNSUPPORTED'}, node ${process.versions.node}${n.ok ? '' : ' (TOO OLD)'}`);
    return t && n.ok ? 0 : 1;
}

if (require.main === module) {
    const [cmd, ...rest] = process.argv.slice(2);
    const done = (code) => { process.exitCode = code; };
    const nc = nodeCheck();
    if (nc.msg) log(nc.msg);
    if (!nc.ok) done(1);
    else if (cmd === 'self-test') done(selfTest());
    else if (cmd === 'cli') runCli({ argv: rest }).then(done, (e) => { log(`FATAL: ${e && e.message}`); done(1); });
    else runServer({ argv: process.argv.slice(2) }).then(done, (e) => { log(`FATAL: ${e && e.message}`); done(1); });
}

module.exports = {
    LOADER_VERSION, PINNED_PUBLIC_KEY_PEM, ORIGINS, TARGETS, RESTART_EXIT_CODE, BOUND_PREFIX,
    semverGt, parseSemver, currentTarget, boundMessage, loadPublicKey, verifyBundle, pickArtifact, decide,
    layout, readState, readInstall, writeJsonAtomic, installArtifact, prepareRun, updatePass, pruneBundles,
    makeRequest, fetchChannel, runServer, runCli, childEnv, bundleFile, sidecarFile, nodeCheck,
};
