'use strict';

const fs = require('node:fs');
const path = require('node:path');

function isFeatureEnabled(val, defaultVal = true) {
    if (val === undefined || val === null || val === '') return defaultVal;
    const s = String(val).trim().toLowerCase();
    return s === 'true' || s === '1' || s === 'yes' || s === 'on';
}

// Language Server >= 2.42.0 redacts csrfToken from index.html and writes it to hub_<port>.json.
function readHubDiscoveryCsrfToken(port, homeDir = process.env.HOME || '/home/developer') {
    const portStr = String(port ?? '').trim();
    if (!/^\d+$/.test(portStr)) return '';
    const portNum = Number(portStr);
    if (portNum <= 0 || portNum > 65535) return '';
    const discoveryPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'daemon', `hub_${portNum}.json`);
    try {
        const data = JSON.parse(fs.readFileSync(discoveryPath, 'utf8'));
        if (data && typeof data.csrfToken === 'string') {
            return data.csrfToken.trim();
        }
    } catch (e) {}
    return '';
}

const LISTEN_PORT = parseInt(process.env.AGY_PORT || '4400', 10);
const AGY_HUB_PORT = parseInt(process.env.AGY_HUB_PORT || process.env.INITIAL_TARGET_PORT || '4402', 10);
const AUTH_PASSWORD = process.env.AUTH_PASSWORD || '';
const PORT_FILE = process.env.PORT_FILE || '/tmp/antigravity_port';
const INSTANCE_NAME = process.env.RC_NAME || 'server-agent';
const TERMINAL_PORT = parseInt(process.env.TERMINAL_PORT || '7681', 10);
const IDE_PORT = parseInt(process.env.IDE_PORT || '8080', 10);

const ENABLE_IDE = isFeatureEnabled(process.env.ENABLE_IDE, true);
const ENABLE_TERMINAL = isFeatureEnabled(process.env.ENABLE_TERMINAL, true);
const TRUST_PROXY = isFeatureEnabled(process.env.TRUST_PROXY, false);

module.exports = {
    isFeatureEnabled,
    readHubDiscoveryCsrfToken,
    LISTEN_PORT,
    AGY_HUB_PORT,
    AUTH_PASSWORD,
    PORT_FILE,
    INSTANCE_NAME,
    TERMINAL_PORT,
    IDE_PORT,
    ENABLE_IDE,
    ENABLE_TERMINAL,
    TRUST_PROXY,
};
