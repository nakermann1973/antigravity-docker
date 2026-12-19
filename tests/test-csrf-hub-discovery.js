const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const { readHubDiscoveryCsrfToken } = require('../proxy/lib/config');
const { injectHubCsrfToken } = require('../proxy/lib/proxy');
const sidecarManager = require('../proxy/sidecar-manager');

function httpGet(port, reqPath, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method: 'GET', headers }, (res) => {
            let body = '';
            res.on('data', (chunk) => body += chunk);
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
        req.on('error', reject);
        req.end();
    });
}

test('Hub Discovery CSRF Token Restoration (LS >= 2.42.0)', async (t) => {
    await t.test('readHubDiscoveryCsrfToken reads valid discovery JSON and rejects invalid ports or corrupt files', () => {
        const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hub-csrf-'));
        const daemonDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'daemon');
        fs.mkdirSync(daemonDir, { recursive: true });

        try {
            for (const badPort of ['', null, undefined, '0', '65536', '-1', '4402/../etc', 'abc']) {
                assert.equal(readHubDiscoveryCsrfToken(badPort, tmpHome), '', `should reject port ${String(badPort)}`);
            }
            assert.equal(readHubDiscoveryCsrfToken(4402, tmpHome), '');

            const filePath = path.join(daemonDir, 'hub_4402.json');
            fs.writeFileSync(filePath, JSON.stringify({
                pid: 1,
                httpPort: 4402,
                lsVersion: '2.42.0',
                csrfToken: '11111111-2222-3333-4444-555555555555',
                subclientType: 'hub'
            }), 'utf8');
            assert.equal(readHubDiscoveryCsrfToken(4402, tmpHome), '11111111-2222-3333-4444-555555555555');
            assert.equal(readHubDiscoveryCsrfToken('4402', tmpHome), '11111111-2222-3333-4444-555555555555');

            fs.writeFileSync(filePath, '{not-json', 'utf8');
            assert.equal(readHubDiscoveryCsrfToken(4402, tmpHome), '');
        } finally {
            fs.rmSync(tmpHome, { recursive: true, force: true });
        }
    });

    await t.test('injectHubCsrfToken restores redacted csrfToken safely without altering populated values', () => {
        const redactedHtml = '<head><script>window.__APP_CONFIG__ = {"productName":"antigravity-cli","csrfToken":"","devMode":false};</script></head>';
        const injected = injectHubCsrfToken(redactedHtml, 'abc-123-$&-token');
        assert.ok(injected.includes('"csrfToken":"abc-123-$&-token"'));

        // Preserves existing non-empty token
        const populatedHtml = '<head><script>window.__APP_CONFIG__ = {"productName":"antigravity-cli","csrfToken":"existing-token"};</script></head>';
        assert.equal(injectHubCsrfToken(populatedHtml, 'new-token'), populatedHtml);

        // Escapes '<' to prevent inline script tag breakout
        const escaped = injectHubCsrfToken(redactedHtml, 'tok</script><img src=x>');
        assert.ok(!escaped.includes('</script><img'));
        assert.ok(escaped.includes('\\u003c/script>'));
    });

    await t.test('sidecarManager.fetchCsrfFromAddress falls back to hub_<port>.json when HTML redacts csrfToken', async () => {
        const origHome = process.env.HOME;
        const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sidecar-hub-'));
        const daemonDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'daemon');
        fs.mkdirSync(daemonDir, { recursive: true });

        const mockServer = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<!doctype html><html><head><script>window.__APP_CONFIG__ = {"productName":"antigravity-cli","csrfToken":""};</script></head><body></body></html>');
        });
        await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
        const mockPort = mockServer.address().port;

        fs.writeFileSync(
            path.join(daemonDir, `hub_${mockPort}.json`),
            JSON.stringify({ httpPort: mockPort, csrfToken: 'hub-discovery-token-999' }),
            'utf8'
        );

        process.env.HOME = tmpHome;
        try {
            const token = await sidecarManager.fetchCsrfFromAddress(`127.0.0.1:${mockPort}`);
            assert.equal(token, 'hub-discovery-token-999');
        } finally {
            process.env.HOME = origHome;
            mockServer.close();
            fs.rmSync(tmpHome, { recursive: true, force: true });
        }
    });

    await t.test('entrypoint.sh removes stale hub_<port>.json on daemon startup', () => {
        const entrypoint = fs.readFileSync(path.join(__dirname, '..', 'entrypoint.sh'), 'utf8');
        assert.match(entrypoint, /rm -f [^\n]*antigravity-cli\/daemon\/hub_\$\{AGY_HUB_PORT\}\.json/);
    });

    await t.test('auth-proxy injects hub discovery csrfToken only for authenticated requests and handles COOP header', async () => {
        const TEST_PROXY_PORT = 19940;
        const TEST_PASSWORD = 'csrf-test-password';
        const HUB_CSRF_TOKEN = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

        const mockUpstream = http.createServer((req, res) => {
            res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Cross-Origin-Opener-Policy': 'same-origin'
            });
            res.end('<!doctype html><html><head><script>window.__APP_CONFIG__ = {"productName":"antigravity-cli","csrfToken":"","appVersion":"","devMode":false};</script></head><body></body></html>');
        });
        await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
        const testHubPort = mockUpstream.address().port;

        const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-proxy-csrf-'));
        const daemonDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'daemon');
        fs.mkdirSync(daemonDir, { recursive: true });
        fs.writeFileSync(
            path.join(daemonDir, `hub_${testHubPort}.json`),
            JSON.stringify({ pid: 1, httpPort: testHubPort, lsVersion: '2.42.0', csrfToken: HUB_CSRF_TOKEN }),
            'utf8'
        );

        const proxyProc = spawn(process.execPath, [path.join(__dirname, '../proxy/auth-proxy.js')], {
            env: {
                ...process.env,
                HOME: tmpHome,
                AGY_PORT: String(TEST_PROXY_PORT),
                AGY_HUB_PORT: String(testHubPort),
                AUTH_PASSWORD: TEST_PASSWORD,
                PORT_FILE: '/tmp/test_csrf_hub_port_nonexistent',
                ENABLE_IDE: 'false',
                ENABLE_TERMINAL: 'false',
                ENABLE_TRANSLATION_PROXY: 'false'
            },
            stdio: ['ignore', 'pipe', 'pipe']
        });

        try {
            let ready = false;
            for (let i = 0; i < 30; i++) {
                try {
                    const r = await fetch(`http://127.0.0.1:${TEST_PROXY_PORT}/status`);
                    if (r.status === 200 || r.status === 503) {
                        ready = true;
                        break;
                    }
                } catch (e) {}
                await new Promise((r) => setTimeout(r, 100));
            }
            assert.ok(ready, 'Proxy failed to start');

            // 1. Unauthenticated request must NOT leak the CSRF token
            const unauthRes = await fetch(`http://127.0.0.1:${TEST_PROXY_PORT}/?useWebSocket=true`);
            const unauthBody = await unauthRes.text();
            assert.ok(!unauthBody.includes(HUB_CSRF_TOKEN), 'Unauthenticated login page must never contain CSRF token');

            // 2. Authenticate and fetch index page on localhost (COOP preserved, CSRF injected)
            const loginRes = await fetch(`http://127.0.0.1:${TEST_PROXY_PORT}/__auth/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ password: TEST_PASSWORD }).toString(),
                redirect: 'manual'
            });
            const cookie = loginRes.headers.get('set-cookie')?.split(';')[0];
            assert.ok(cookie, 'Expected auth session cookie');

            const authLocalRes = await httpGet(TEST_PROXY_PORT, '/?useWebSocket=true', { Cookie: cookie });
            assert.equal(authLocalRes.status, 200);
            assert.equal(authLocalRes.headers['cross-origin-opener-policy'], 'same-origin');
            assert.ok(authLocalRes.body.includes(`"csrfToken":"${HUB_CSRF_TOKEN}"`));

            // 3. Plain HTTP non-localhost host strips COOP to avoid untrustworthy-origin warnings
            const nonLocalHttpRes = await httpGet(TEST_PROXY_PORT, '/?useWebSocket=true', {
                Host: `agy.docker:${TEST_PROXY_PORT}`,
                Cookie: cookie
            });
            assert.equal(nonLocalHttpRes.status, 200);
            assert.equal(nonLocalHttpRes.headers['cross-origin-opener-policy'], undefined);
            assert.ok(nonLocalHttpRes.body.includes(`"csrfToken":"${HUB_CSRF_TOKEN}"`));

            // 4. HTTPS (via X-Forwarded-Proto) non-localhost host preserves COOP
            const nonLocalHttpsRes = await httpGet(TEST_PROXY_PORT, '/?useWebSocket=true', {
                Host: 'agy.picton.nom.za',
                'X-Forwarded-Proto': 'https',
                Cookie: cookie
            });
            assert.equal(nonLocalHttpsRes.status, 200);
            assert.equal(nonLocalHttpsRes.headers['cross-origin-opener-policy'], 'same-origin');
        } finally {
            proxyProc.kill('SIGKILL');
            mockUpstream.close();
            fs.rmSync(tmpHome, { recursive: true, force: true });
        }
    });
});
