import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchWebcams } from './lib/scraper.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PUBLIC_DIR = path.resolve(__dirname, 'public');
const HLS_MIN_PATH = path.resolve(__dirname, 'node_modules', 'hls.js', 'dist', 'hls.min.js');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

let cachedAllowedHosts = new Set();

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, statusCode, message) {
  res.writeHead(statusCode, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(message);
}

function toProxyPath(resolvedUrl) {
  return `/api/proxy?url=${encodeURIComponent(resolvedUrl)}`;
}

/**
 * Rewrites relative/absolute segment and playlist URIs inside an m3u8 manifest
 * so all nested requests flow through `/api/proxy`.
 *
 * @param {string} manifestText
 * @param {string} baseUrl
 * @returns {string}
 */
export function rewriteM3u8Manifest(manifestText, baseUrl) {
  const lines = manifestText.split(/\r?\n/);
  const rewritten = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;

    if (trimmed.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (_match, rawUri) => {
        try {
          const resolved = new URL(rawUri, baseUrl).toString();
          return `URI="${toProxyPath(resolved)}"`;
        } catch {
          return `URI="${rawUri}"`;
        }
      });
    }

    try {
      const resolved = new URL(trimmed, baseUrl).toString();
      return toProxyPath(resolved);
    } catch {
      return line;
    }
  });

  return rewritten.join('\n');
}

async function getAllowedProxyHosts() {
  if (cachedAllowedHosts.size > 0) {
    return cachedAllowedHosts;
  }
  const data = await fetchWebcams();
  cachedAllowedHosts = new Set(data.allowedHosts || []);
  return cachedAllowedHosts;
}

async function handleApiWebcams(reqUrl, res) {
  const forceRefresh = reqUrl.searchParams.get('refresh') === '1';
  try {
    const data = await fetchWebcams({ forceRefresh });
    cachedAllowedHosts = new Set(data.allowedHosts || []);

    sendJson(res, 200, {
      sourceUrl: data.sourceUrl,
      fetchedAt: data.fetchedAt,
      checkedAt: data.checkedAt,
      allCount: data.allCount,
      activeCount: data.activeCount,
      active: data.active,
    });
  } catch (error) {
    sendJson(res, 502, {
      error: error instanceof Error ? error.message : 'Failed to fetch webcams.',
    });
  }
}

async function handleApiProxy(reqUrl, res) {
  const rawTarget = reqUrl.searchParams.get('url');
  if (!rawTarget) {
    sendJson(res, 400, { error: 'Missing url query parameter.' });
    return;
  }

  let targetUrl;
  try {
    targetUrl = new URL(rawTarget);
  } catch {
    sendJson(res, 400, { error: 'Invalid url query parameter.' });
    return;
  }

  if (targetUrl.protocol !== 'https:') {
    sendJson(res, 403, { error: 'Only HTTPS stream URLs are permitted.' });
    return;
  }

  let allowedHosts;
  try {
    allowedHosts = await getAllowedProxyHosts();
  } catch {
    sendJson(res, 502, { error: 'Could not verify allowed stream hosts.' });
    return;
  }

  if (!allowedHosts.has(targetUrl.hostname.toLowerCase())) {
    sendJson(res, 403, { error: 'Target host is not in the webcam stream allowlist.' });
    return;
  }

  try {
    const upstream = await fetch(targetUrl.toString(), {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(12_000),
    });

    const finalHost = new URL(upstream.url).hostname.toLowerCase();
    if (!allowedHosts.has(finalHost)) {
      sendJson(res, 403, { error: 'Redirected host is not permitted.' });
      return;
    }

    if (!upstream.ok) {
      sendText(res, upstream.status, `Upstream error: HTTP ${upstream.status}`);
      return;
    }

    const contentType = upstream.headers.get('content-type') || '';
    const isPlaylist =
      targetUrl.pathname.toLowerCase().endsWith('.m3u8') ||
      contentType.toLowerCase().includes('mpegurl');

    if (isPlaylist) {
      const manifestText = await upstream.text();
      const rewritten = rewriteM3u8Manifest(manifestText, upstream.url);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      res.end(rewritten);
      return;
    }

    const buffer = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(200, {
      'Content-Type': contentType || 'application/octet-stream',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    res.end(buffer);
  } catch (error) {
    sendJson(res, 502, {
      error: error instanceof Error ? error.message : 'Upstream stream proxy failed.',
    });
  }
}

async function serveFile(
  filePath,
  contentType,
  res,
  cacheControl = 'no-cache, no-store, must-revalidate',
) {
  try {
    const content = await fs.readFile(filePath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
    });
    res.end(content);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      sendText(res, 404, 'Not Found');
      return;
    }
    sendText(res, 500, 'Internal Server Error');
  }
}

async function handleStatic(reqPath, res) {
  if (reqPath === '/vendor/hls.min.js') {
    await serveFile(
      HLS_MIN_PATH,
      'text/javascript; charset=utf-8',
      res,
      'public, max-age=86400',
    );
    return;
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(reqPath);
  } catch {
    sendText(res, 400, 'Bad Request');
    return;
  }

  const relativePath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const resolved = path.resolve(PUBLIC_DIR, relativePath);

  if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
    sendText(res, 403, 'Forbidden');
    return;
  }

  const ext = path.extname(resolved).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  await serveFile(resolved, contentType, res);
}

/**
 * Creates the HTTP server instance for the Uludağ webcam wall app.
 */
export function createAppServer() {
  return http.createServer(async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendText(res, 405, 'Method Not Allowed');
      return;
    }

    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (reqUrl.pathname === '/healthz') {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (reqUrl.pathname === '/api/webcams') {
      await handleApiWebcams(reqUrl, res);
      return;
    }

    if (reqUrl.pathname === '/api/proxy') {
      await handleApiProxy(reqUrl, res);
      return;
    }

    await handleStatic(reqUrl.pathname, res);
  });
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST !== undefined ? process.env.HOST.trim() : '127.0.0.1';
  const server = createAppServer();
  const onListen = () => {
    console.log(`Uludag webcam wall listening at http://${host || '0.0.0.0'}:${port}`);
  };
  if (host) {
    server.listen(port, host, onListen);
  } else {
    server.listen(port, onListen);
  }

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
