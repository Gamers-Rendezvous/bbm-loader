'use strict';
// Better Bot Maker loader - container healthcheck. Proprietary - All rights reserved.
// Same port order as the app: BBM_PORT > PORT > SERVER_PORT > 8787. GET /healthz must be 200.
const pick = () => {
    for (const n of ['BBM_PORT', 'PORT', 'SERVER_PORT']) {
        const v = String(process.env[n] || '').trim();
        if (/^\d{1,5}$/.test(v) && +v >= 1 && +v <= 65535) return +v;
    }
    return 8787;
};
require('http').get({ host: '127.0.0.1', port: pick(), path: '/healthz', timeout: 4000 }, (r) => process.exit(r.statusCode === 200 ? 0 : 1))
    .on('error', () => process.exit(1)).on('timeout', () => process.exit(1));
