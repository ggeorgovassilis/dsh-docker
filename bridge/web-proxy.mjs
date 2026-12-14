/**
 * Reverse proxy that exposes the DSH web UI on a publishable address.
 *
 * `dsh web` refuses to bind a wildcard address (it would expose remote code
 * execution to the network), so it listens on loopback only. This proxy
 * binds a publishable address and forwards HTTP and WebSocket traffic to
 * that loopback listener.
 *
 * The request authority is forwarded **unchanged**. DSH's browser-trust
 * fence compares the request `Host` with the `Origin` a browser attaches and
 * rejects every `/api` call and WebSocket upgrade whenever the two differ.
 * Rewriting `Host` here would make that fence compare a browser's
 * `http://host:opened-port` origin against a rewritten loopback authority and
 * answer 403 to every browser API call, while native clients (no `Origin`)
 * kept working — a silent split-brain that no log would show. The proxy also
 * does not authenticate: the launch-token exchange and the signed, authority
 * bound session cookie stay with `dsh web`. Authorities that are not loopback
 * must therefore be declared to `dsh web` with `--trusted-host`; the
 * supervisor does that from `WEB_TRUSTED_HOSTS`.
 *
 * Every request and upgrade is logged as one JSON line: failures (4xx/5xx and
 * aborted requests) always, successful requests at `WEB_PROXY_LOG=debug`.
 * Upgrades are logged when they open and close. A read-only counters document
 * is served at `GET /__web-proxy/status` (disable with `WEB_PROXY_STATUS=0`).
 * Before this existed a 403 storm, a stalled upstream and a healthy proxy were
 * indistinguishable: `dsh web` answers no request log, and this process
 * answered none at all.
 *
 * @module dsh-api-runtime/web-proxy
 */

import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const STATUS_PATH = '/__web-proxy/status';
const REDACTED = 'REDACTED';

/** Hide launch tokens and other query credentials before a path reaches a log. */
export function redactPath(target) {
  return String(target ?? '/').replace(/([?&](?:token|access_token|api_key)=)[^&]*/gi, `$1${REDACTED}`);
}

/**
 * Create the proxy server.
 *
 * @param {object} options
 * @param {string} options.bind - address to listen on.
 * @param {number} options.port - port to listen on.
 * @param {string} options.targetHost - `dsh web` host.
 * @param {number} options.targetPort - `dsh web` port.
 * @param {string} [options.logLevel] - `debug`, `info`, `warn` or `error`.
 * @param {boolean} [options.status] - serve the counters route.
 * @param {number} [options.timeoutMs] - upstream response timeout; 0 disables it.
 *   Off by default: a single RPC or stream may legitimately stay open for
 *   minutes, so a short blanket timeout would be its own outage.
 * @param {(level: string, msg: string, fields: object) => void} [options.log]
 * @returns {import('node:http').Server} with a `proxyStats` property.
 */
export function createWebProxy({
  bind,
  port,
  targetHost,
  targetPort,
  logLevel = 'info',
  status = true,
  timeoutMs = 0,
  log,
} = {}) {
  const threshold = LEVELS[String(logLevel).toLowerCase()] ?? LEVELS.info;
  const emit =
    log ??
    ((level, msg, fields) => {
      if ((LEVELS[level] ?? LEVELS.info) < threshold) return;
      process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields })}\n`);
    });

  const stats = {
    startedAt: new Date().toISOString(),
    requests: 0,
    inFlight: 0,
    responses: { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0, other: 0 },
    aborted: 0,
    upstreamErrors: 0,
    timeouts: 0,
    upgrades: 0,
    upgradesOpen: 0,
    upgradesClosed: 0,
  };

  const countStatus = (statusCode) => {
    const bucket = statusCode >= 200 && statusCode < 600 ? `${Math.floor(statusCode / 100)}xx` : 'other';
    stats.responses[bucket] += 1;
  };

  const server = http.createServer((req, res) => {
    const startedAt = process.hrtime.bigint();
    const target = redactPath(req.url);

    if (status && req.method === 'GET' && req.url === STATUS_PATH) {
      const body = JSON.stringify(
        { ...stats, target: `${targetHost}:${targetPort}`, uptimeMs: Date.now() - Date.parse(stats.startedAt) },
        null,
        2,
      );
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`${body}\n`);
      return;
    }

    stats.requests += 1;
    stats.inFlight += 1;

    let finished = false;
    const finish = (event) => {
      if (finished) return;
      finished = true;
      stats.inFlight -= 1;
      const durationMs = Number((process.hrtime.bigint() - startedAt) / 1_000_000n);
      const statusCode = res.statusCode;
      if (event === 'response') countStatus(statusCode);
      else stats.aborted += 1;
      const level = event !== 'response' ? 'warn' : statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'debug';
      emit(level, 'web proxy request', {
        method: req.method,
        path: target,
        status: statusCode,
        durationMs,
        ...(event === 'response' ? {} : { outcome: event }),
      });
    };

    res.on('finish', () => finish('response'));
    res.on('close', () => finish(res.writableFinished ? 'response' : 'client-closed'));

    const upstream = http.request(
      {
        host: targetHost,
        port: targetPort,
        method: req.method,
        path: req.url,
        // Forward the browser-facing authority untouched; DSH's fence owns it.
        headers: req.headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );

    if (timeoutMs > 0) {
      upstream.setTimeout(timeoutMs, () => {
        stats.timeouts += 1;
        upstream.destroy(new Error(`upstream response timeout after ${timeoutMs} ms`));
      });
    }

    upstream.on('error', (error) => {
      stats.upstreamErrors += 1;
      emit('warn', 'web proxy upstream error', {
        method: req.method,
        path: target,
        code: error?.code ?? null,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Bad gateway');
    });

    req.on('error', () => upstream.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });

  server.on('upgrade', (req, socket, head) => {
    const startedAt = process.hrtime.bigint();
    const target = redactPath(req.url);
    stats.upgrades += 1;
    stats.upgradesOpen += 1;
    emit('info', 'web proxy upgrade open', { method: req.method, path: target, origin: req.headers.origin ?? null });

    let closed = false;
    const done = (reason) => {
      if (closed) return;
      closed = true;
      stats.upgradesOpen -= 1;
      stats.upgradesClosed += 1;
      emit(reason === 'error' ? 'warn' : 'info', 'web proxy upgrade closed', {
        path: target,
        reason,
        durationMs: Number((process.hrtime.bigint() - startedAt) / 1_000_000n),
      });
    };

    const headers = req.headers;
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (const [name, value] of Object.entries(headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const item of value) lines.push(`${name}: ${item}`);
      else lines.push(`${name}: ${value}`);
    }

    const upstream = net.connect(targetPort, targetHost, () => {
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length > 0) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });

    upstream.on('error', (error) => {
      stats.upstreamErrors += 1;
      emit('warn', 'web proxy upgrade error', {
        path: target,
        code: error?.code ?? null,
        error: error instanceof Error ? error.message : String(error),
      });
      done('error');
      socket.destroy();
    });
    upstream.on('close', () => {
      done('upstream-closed');
      socket.destroy();
    });
    socket.on('error', () => {
      done('client-error');
      upstream.destroy();
    });
    socket.on('close', () => {
      done('client-closed');
      upstream.destroy();
    });
  });

  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  server.proxyStats = stats;
  return server;
}

function main() {
  const bind = process.env.WEB_BIND || '0.0.0.0';
  const port = Number(process.env.WEB_PORT || 8080);
  const targetHost = process.env.WEB_INTERNAL_HOST || '127.0.0.1';
  const targetPort = Number(process.env.WEB_INTERNAL_PORT || 8081);
  const logLevel = process.env.WEB_PROXY_LOG || process.env.LOG_LEVEL || 'info';
  const status = (process.env.WEB_PROXY_STATUS ?? '1') !== '0';
  const timeoutMs = Number(process.env.WEB_PROXY_TIMEOUT_MS || 0);

  if (!LEVELS[String(logLevel).toLowerCase()]) {
    process.stderr.write(`${JSON.stringify({ level: 'warn', msg: 'invalid log level, using info', logLevel })}\n`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    process.stderr.write(`${JSON.stringify({ level: 'warn', msg: 'invalid WEB_PROXY_TIMEOUT_MS, disabling', timeoutMs })}\n`);
  }

  const server = createWebProxy({
    bind,
    port,
    targetHost,
    targetPort,
    logLevel,
    status,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0,
  });

  server.listen(port, bind, () => {
    process.stdout.write(
      `${JSON.stringify({
        level: 'info',
        msg: 'web proxy listening',
        bind,
        port,
        target: `${targetHost}:${targetPort}`,
        status: status ? STATUS_PATH : null,
        logLevel,
      })}\n`,
    );
  });

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

const entrypoint = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entrypoint === fileURLToPath(import.meta.url)) {
  main();
}
