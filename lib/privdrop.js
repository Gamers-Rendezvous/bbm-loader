'use strict';
// Better Bot Maker loader - never run as root.
// Proprietary - All rights reserved. See ../LICENSE.
//
// Same rules as the app's own container start (the app's headless/privdrop.js), so a
// host that forces a ROOT start (Railway RAILWAY_RUN_UID=0, Unraid --user 0:0) works:
//   root + BBM_RUN_UID set -> give the data dir tree to BBM_RUN_UID:BBM_RUN_GID (lstat only:
//     never follows symlinks, never leaves the data dir's filesystem, skips multiply-linked
//     files), drop to that uid/gid (no supplementary groups) and VERIFY root can't come back.
//   root + no BBM_RUN_UID -> refused, unless BBM_ALLOW_ROOT=1 (explicit, discouraged).
//   not root -> nothing to do.
// Runs BEFORE the loader downloads or writes anything, so the cache, the verified bundle and
// the app process are never owned by / run as root. The app then sees a non-root uid and its
// own privdrop is a no-op.

const realFs = require('fs');
const path = require('path');

function parseId(raw, name) {
    const s = String(raw == null ? '' : raw).trim();
    if (!/^\d+$/.test(s)) throw new Error(`${name} must be a whole number (got "${s.slice(0, 20)}")`);
    const n = Number(s);
    if (n < 1 || n > 2147483646) throw new Error(`${name} must be 1-2147483646 (0 = root is refused)`);
    return n;
}

function fixOwnership(dir, uid, gid, fs = realFs) {
    const rootSt = fs.lstatSync(dir);
    if (!rootSt.isDirectory()) throw new Error(`data dir ${dir} is not a directory`);
    let changed = 0;
    const stack = [dir];
    while (stack.length) {
        const p = stack.pop();
        let st;
        try { st = fs.lstatSync(p); } catch { continue; }
        if (st.isSymbolicLink() || st.dev !== rootSt.dev) continue;
        const isDir = st.isDirectory();
        if (!isDir && !st.isFile()) continue;
        if (!isDir && st.nlink > 1) continue;
        if (st.uid !== uid || st.gid !== gid) { fs.lchownSync(p, uid, gid); changed++; }
        if (isDir) {
            let names;
            try { names = fs.readdirSync(p); } catch { continue; }
            for (const n of names) stack.push(path.posix.join(p, n));
        }
    }
    return changed;
}

// -> { dropped:false, root:false } | { dropped:false, root:true } (BBM_ALLOW_ROOT) | { dropped:true, uid, gid, changed }
// Throws on any failure: the caller exits (never continues as root by accident).
function dropRoot({ dataDir, env = process.env, proc = process, fs = realFs, log = () => {} } = {}) {
    if (!proc || typeof proc.getuid !== 'function' || proc.getuid() !== 0) return { dropped: false, root: false };
    const want = env.BBM_RUN_UID != null && String(env.BBM_RUN_UID).trim() !== '';
    if (!want) {
        if (String(env.BBM_ALLOW_ROOT || '').trim() === '1') { log('WARNING: running as root because BBM_ALLOW_ROOT=1'); return { dropped: false, root: true }; }
        throw new Error('started as root with no BBM_RUN_UID - set BBM_RUN_UID/BBM_RUN_GID (or run as a normal user)');
    }
    const uid = parseId(env.BBM_RUN_UID, 'BBM_RUN_UID');
    const gid = parseId(env.BBM_RUN_GID != null && String(env.BBM_RUN_GID).trim() !== '' ? env.BBM_RUN_GID : uid, 'BBM_RUN_GID');
    if (!dataDir) throw new Error('no data dir to prepare');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const changed = fixOwnership(dataDir, uid, gid, fs);
    if (changed) log(`started as root: gave ${changed} item(s) in ${dataDir} to ${uid}:${gid}`);
    proc.setgroups([]);
    proc.setgid(gid);
    proc.setuid(uid);
    if (proc.getuid() !== uid || proc.getgid() !== gid) throw new Error('privilege drop did not take effect');
    let regained = false;
    try { proc.setuid(0); regained = true; } catch { /* expected */ }
    if (regained) throw new Error('privilege drop is reversible - refusing to continue');
    log(`started as root: now running as ${uid}:${gid}`);
    return { dropped: true, uid, gid, changed };
}

module.exports = { dropRoot, fixOwnership, parseId };
