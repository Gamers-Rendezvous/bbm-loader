'use strict';
// Better Bot Maker loader - minimal, strict ustar (tar.gz) writer + reader.
// Proprietary - All rights reserved. See ../LICENSE.
//
// The reader only ever runs on bytes whose sha256 + Ed25519 signature were ALREADY
// verified, but it is still strict (defence in depth): regular files and directories
// only (no symlinks, hard links, devices, pax/GNU extension headers), relative paths
// only, no "..", no backslashes, no NUL, every path must stay inside the target dir,
// header checksums must match, and total size / entry count are capped.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const BLOCK = 512;
const MAX_ENTRIES = 50000;
const MAX_UNPACKED_BYTES = 600 * 1024 * 1024;
const NAME_RE = /^[A-Za-z0-9._@+\-~ ()[\]{},=#&!$%']+(?:\/[A-Za-z0-9._@+\-~ ()[\]{},=#&!$%']+)*$/;

function safeRelPath(p) {
    if (typeof p !== 'string' || !p || p.length > 255) return null;
    const s = p.endsWith('/') ? p.slice(0, -1) : p;
    if (!s || !NAME_RE.test(s)) return null;
    for (const seg of s.split('/')) if (seg === '.' || seg === '..' || seg === '') return null;
    return s;
}

function octal(n, len) {
    const s = n.toString(8);
    if (s.length > len - 1) throw new Error('tar: number too large for header field');
    return s.padStart(len - 1, '0') + '\0';
}

function splitName(name) {
    if (Buffer.byteLength(name) <= 100) return { name, prefix: '' };
    for (let i = name.length - 1; i > 0; i--) {
        if (name[i] !== '/') continue;
        const prefix = name.slice(0, i), rest = name.slice(i + 1);
        if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100 && rest) return { name: rest, prefix };
    }
    throw new Error('tar: path too long: ' + name.slice(0, 80));
}

function header(name, size, type, mode) {
    const h = Buffer.alloc(BLOCK, 0);
    const n = splitName(name);
    h.write(n.name, 0, 100, 'utf8');
    h.write(octal(mode, 8), 100, 'ascii');
    h.write(octal(0, 8), 108, 'ascii');
    h.write(octal(0, 8), 116, 'ascii');
    h.write(octal(size, 12), 124, 'ascii');
    h.write(octal(0, 12), 136, 'ascii'); // mtime 0 -> deterministic bundles
    h.fill(0x20, 148, 156);              // checksum placeholder (spaces)
    h.write(type, 156, 'ascii');
    h.write('ustar\0', 257, 'ascii');
    h.write('00', 263, 'ascii');
    h.write(n.prefix, 345, 155, 'utf8');
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += h[i];
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
    return h;
}

// entries: [{ name, data: Buffer, mode? }] (files only; directories are implied).
// Sorted by name -> the same input always gives the same bytes.
function pack(entries) {
    const parts = [];
    const seen = new Set();
    for (const e of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        const name = safeRelPath(e.name);
        if (!name || name !== e.name) throw new Error('tar: unsafe path: ' + String(e.name).slice(0, 80));
        if (seen.has(name)) throw new Error('tar: duplicate path: ' + name);
        seen.add(name);
        const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data);
        parts.push(header(name, data.length, '0', e.mode === 0o755 ? 0o755 : 0o644), data);
        const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
        if (pad) parts.push(Buffer.alloc(pad, 0));
    }
    parts.push(Buffer.alloc(BLOCK * 2, 0));
    return zlib.gzipSync(Buffer.concat(parts), { level: 9 });
}

function readStr(buf, off, len) {
    const end = buf.indexOf(0, off);
    return buf.toString('utf8', off, end >= 0 && end < off + len ? end : off + len);
}
function readOctal(buf, off, len) {
    const s = readStr(buf, off, len).trim();
    if (!/^[0-7]*$/.test(s)) throw new Error('tar: bad number field');
    return s ? parseInt(s, 8) : 0;
}

// Parse a tar.gz buffer -> [{ name, type: 'file'|'dir', mode, data }]. Throws on anything odd.
function list(gzBuf, { maxBytes = MAX_UNPACKED_BYTES, maxEntries = MAX_ENTRIES } = {}) {
    const tar = zlib.gunzipSync(gzBuf, { maxOutputLength: maxBytes });
    const out = [];
    const seen = new Set();
    let off = 0;
    while (off + BLOCK <= tar.length) {
        const h = tar.subarray(off, off + BLOCK);
        if (h.every((b) => b === 0)) return out; // end of archive
        let sum = 0;
        for (let i = 0; i < BLOCK; i++) sum += (i >= 148 && i < 156) ? 0x20 : h[i];
        if (sum !== readOctal(h, 148, 8)) throw new Error('tar: header checksum mismatch');
        if (readStr(h, 257, 6) !== 'ustar') throw new Error('tar: not a ustar archive');
        const type = String.fromCharCode(h[156] || 0x30);
        const prefix = readStr(h, 345, 155);
        const rawName = (prefix ? prefix + '/' : '') + readStr(h, 0, 100);
        const name = safeRelPath(rawName);
        if (!name) throw new Error('tar: unsafe path in archive');
        const size = readOctal(h, 124, 12);
        off += BLOCK;
        if (type === '0') {
            if (off + size > tar.length) throw new Error('tar: truncated archive');
            if (seen.has(name)) throw new Error('tar: duplicate path in archive');
            seen.add(name);
            out.push({ name, type: 'file', mode: readOctal(h, 100, 8) & 0o111 ? 0o755 : 0o644, data: tar.subarray(off, off + size) });
            off += Math.ceil(size / BLOCK) * BLOCK;
        } else if (type === '5') {
            if (size !== 0) throw new Error('tar: directory with data');
            out.push({ name, type: 'dir', mode: 0o755, data: null });
        } else {
            throw new Error('tar: unsupported entry type (links/devices/extensions are refused)');
        }
        if (out.length > maxEntries) throw new Error('tar: too many entries');
    }
    throw new Error('tar: missing end-of-archive marker');
}

// Extract into destDir (must not exist yet, or be empty). Never follows/creates links.
function extract(gzBuf, destDir, opts) {
    const entries = list(gzBuf, opts);
    const root = path.resolve(destDir);
    fs.mkdirSync(root, { recursive: true, mode: 0o755 });
    for (const e of entries) {
        const target = path.resolve(root, ...e.name.split('/'));
        if (target !== root && !target.startsWith(root + path.sep)) throw new Error('tar: path escapes target');
        if (e.type === 'dir') { fs.mkdirSync(target, { recursive: true, mode: 0o755 }); continue; }
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
        // 'wx' = fail if anything (incl. a planted symlink) already exists at that path.
        fs.writeFileSync(target, e.data, { flag: 'wx', mode: e.mode });
    }
    return entries.length;
}

module.exports = { pack, list, extract, safeRelPath, MAX_UNPACKED_BYTES };
