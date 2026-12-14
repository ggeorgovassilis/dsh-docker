/**
 * Tests for the web proxy: authority passthrough, request logging, counters
 * and the WebSocket upgrade path.
 *
 * The authority passthrough is the load-bearing assertion: DSH's browser-trust
 * fence compares `Host` with `Origin`, so a rewritten `Host` turns every
 * browser API call into 403 while native clients keep working.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { describe, it } from 'node:test';

import { createWebProxy, redactPath } from '../bridge/web-proxy.mjs';

async function listen(server, host = '127.0.0.1') {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

async function close(server) {
  await new Promise((resolve) => server.close(() => resolve()));
}

/** One HTTP request with explicit headers, so Host and Origin are ours to set. */
function request(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function collector() {
  const entries = [];
  return {
    entries,
    log: (level, msg, fields) => entries.push({ level, msg, fields }),
  };
}

describe('redactPath', () => {
  it('hides launch tokens and keeps the rest of the query', () => {
    assert.equal(redactPath('/?token=abc123&x=1'), '/?token=REDACTED&x=1');
    assert.equal(redactPath('/api/session/modelCatalog?access_token=zzz'), '/api/session/modelCatalog?access_token=REDACTED');
    assert.equal(redactPath('/api/session/modelCatalog'), '/api/session/modelCatalog');
  });
});

describe('createWebProxy', () => {
  it('forwards Host and Origin untouched and logs one line per request', async () => {
    const seen = [];
    const upstream = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    const upstreamPort = await listen(upstream);

    const { entries, log } = collector();
    const proxy = createWebProxy({
      bind: '127.0.0.1',
      targetHost: '127.0.0.1',
      targetPort: upstreamPort,
      logLevel: 'debug',
      log,
    });
    const proxyPort = await listen(proxy);

    try {
      const response = await request(proxyPort, {
        method: 'POST',
        path: '/api/session/modelCatalog?token=secret-token',
        headers: {
          host: 'example.test:4321',
          origin: 'http://example.test:4321',
          'content-type': 'application/json',
        },
        body: '{"args":{}}',
      });

      assert.equal(response.status, 200);
      assert.equal(seen.length, 1);
      assert.equal(seen[0].headers.host, 'example.test:4321', 'Host must reach dsh web unchanged');
      assert.equal(seen[0].headers.origin, 'http://example.test:4321');
      assert.equal(seen[0].body, '{"args":{}}');

      const status = await request(proxyPort, { path: '/__web-proxy/status' });
      assert.equal(status.status, 200);
      const counters = JSON.parse(status.text);
      assert.equal(counters.requests, 1, 'the status route is not counted as a proxied request');
      assert.equal(counters.responses['2xx'], 1);
      assert.equal(counters.upstreamErrors, 0);

      const logged = entries.filter((entry) => entry.msg === 'web proxy request');
      assert.equal(logged.length, 1);
      assert.equal(logged[0].fields.status, 200);
      assert.equal(logged[0].fields.method, 'POST');
      assert.equal(logged[0].fields.path, '/api/session/modelCatalog?token=REDACTED');
      assert.equal(typeof logged[0].fields.durationMs, 'number');
      assert.ok(!JSON.stringify(entries).includes('secret-token'), 'no log line may carry the launch token');
    } finally {
      await close(proxy);
      await close(upstream);
    }
  });

  it('answers 502 and counts an unreachable upstream', async () => {
    const dead = http.createServer();
    const deadPort = await listen(dead);
    await close(dead);

    const { entries, log } = collector();
    const proxy = createWebProxy({
      bind: '127.0.0.1',
      targetHost: '127.0.0.1',
      targetPort: deadPort,
      logLevel: 'debug',
      log,
    });
    const proxyPort = await listen(proxy);

    try {
      const response = await request(proxyPort, { path: '/api', headers: { host: 'example.test:4321' } });
      assert.equal(response.status, 502);
      assert.equal(response.text, 'Bad gateway');
      assert.ok(proxy.proxyStats.upstreamErrors >= 1);
      assert.ok(entries.some((entry) => entry.level === 'warn' && entry.msg === 'web proxy upstream error'));
    } finally {
      await close(proxy);
    }
  });

  it('pipes a WebSocket upgrade and counts it', async () => {
    let upgradeRequest = '';
    const upstream = net.createServer((socket) => {
      socket.once('data', (chunk) => {
        upgradeRequest += chunk.toString('latin1');
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      });
      socket.on('error', () => {});
    });
    const upstreamPort = await listen(upstream);

    const { entries, log } = collector();
    const proxy = createWebProxy({
      bind: '127.0.0.1',
      targetHost: '127.0.0.1',
      targetPort: upstreamPort,
      logLevel: 'debug',
      log,
    });
    const proxyPort = await listen(proxy);

    const socket = net.connect(proxyPort, '127.0.0.1');
    await once(socket, 'connect');
    socket.write(
      'GET /api/remote.mux HTTP/1.1\r\n' +
        'Host: example.test:4321\r\n' +
        'Origin: http://example.test:4321\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Version: 13\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    );
    const [head] = await once(socket, 'data');
    assert.match(head.toString('latin1'), /^HTTP\/1\.1 101 /);
    assert.match(upgradeRequest, /host: example\.test:4321/i);
    assert.match(upgradeRequest, /origin: http:\/\/example\.test:4321/i);

    socket.destroy();
    for (let i = 0; i < 100 && proxy.proxyStats.upgradesOpen !== 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    try {
      assert.equal(proxy.proxyStats.upgrades, 1);
      assert.equal(proxy.proxyStats.upgradesOpen, 0);
      assert.ok(entries.some((entry) => entry.msg === 'web proxy upgrade open'));
      assert.ok(entries.some((entry) => entry.msg === 'web proxy upgrade closed'));
    } finally {
      await close(proxy);
      await close(upstream);
    }
  });
});
