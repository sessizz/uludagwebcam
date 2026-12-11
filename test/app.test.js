import test from 'node:test';
import assert from 'node:assert/strict';
import { computeGridDimensions } from '../public/grid.js';
import { parseWebcamsFromHtml } from '../lib/scraper.js';
import { createAppServer, rewriteM3u8Manifest } from '../server.js';

test('computeGridDimensions applies 2x2, 3x3, 4x4 rules accurately', () => {
  for (const count of [0, 1, 2, 3, 4]) {
    assert.deepEqual(computeGridDimensions(count), {
      cols: 2,
      rows: 2,
      label: '2×2',
      scrollable: false,
    });
  }

  for (const count of [5, 6, 7, 8, 9]) {
    assert.deepEqual(computeGridDimensions(count), {
      cols: 3,
      rows: 3,
      label: '3×3',
      scrollable: false,
    });
  }

  for (const count of [10, 12, 16]) {
    assert.deepEqual(computeGridDimensions(count), {
      cols: 4,
      rows: 4,
      label: '4×4',
      scrollable: false,
    });
  }

  assert.deepEqual(computeGridDimensions(17), {
    cols: 4,
    rows: 5,
    label: '4×4',
    scrollable: true,
  });
});

test('parseWebcamsFromHtml parses escaped Next.js RSC payloads with Turkish characters and filters active streams', () => {
  const payload = {
    webcams: [
      {
        id: 'cam-1',
        slug: 'uludag-beceren-pisti',
        name: 'Beceren Pisti Kamerası',
        description: 'Başlangıç ve "orta" seviye [1. Bölge] pist görünümü.',
        streamUrl: 'https://live.dgn.net.tr/uludag/pkdwDihF.m3u8',
        snapshotUrl: 'https://live.dgn.net.tr/uludag/pkdwDihF.jpg',
        streamOnline: true,
        streamCheckedAt: '2026-12-11T06:45:00.171Z',
      },
      {
        id: 'cam-2',
        slug: 'uludag-alkoclar',
        name: 'Alkoçlar Pisti Kamerası',
        description: 'Kapalı kamera [test]',
        streamUrl: 'https://live.dgn.net.tr/uludag/668fg61t0j.m3u8',
        snapshotUrl: 'https://live.dgn.net.tr/uludag/668fg61t0j.jpg',
        streamOnline: false,
        streamCheckedAt: '2026-12-11T06:45:00.171Z',
      },
      {
        id: 'cam-3',
        slug: 'uludag-italyan-pisti',
        name: 'İtalyan Pisti Kamerası',
        description: 'Şampiyonluk pisti yayını.',
        streamUrl: 'https://live.dgn.net.tr/uludag/ofez8zmpl2.m3u8',
        snapshotUrl: 'https://live.dgn.net.tr/uludag/ofez8zmpl2.jpg',
        streamOnline: true,
        streamCheckedAt: '2026-12-11T06:45:00.171Z',
      },
    ],
  };

  const rscText = `6:[["$","$L25",null,${JSON.stringify(payload)}]]`;
  const fakeHtml = `<!doctype html><html><body>
    <script>self.__next_f.push([1,"0:unrelated"])</script>
    <script>self.__next_f.push([1,${JSON.stringify(rscText)}])</script>
  </body></html>`;

  const result = parseWebcamsFromHtml(fakeHtml);
  assert.equal(result.all.length, 3);
  assert.equal(result.active.length, 2);
  assert.equal(result.active[0].name, 'Beceren Pisti Kamerası');
  assert.equal(
    result.active[0].description,
    'Başlangıç ve "orta" seviye [1. Bölge] pist görünümü.',
  );
  assert.equal(result.active[1].name, 'İtalyan Pisti Kamerası');
});

test('parseWebcamsFromHtml throws on invalid or missing payload HTML', () => {
  assert.throws(() => parseWebcamsFromHtml(''), /empty/i);
  assert.throws(() => parseWebcamsFromHtml('<html><body>No cameras</body></html>'), /webcams/i);
});

test('rewriteM3u8Manifest rewrites segment and key URIs through /api/proxy', () => {
  const m3u8 = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXTINF:6.000,',
    'pkdwDihF-945.ts',
    'https://live.dgn.net.tr/uludag/pkdwDihF-946.ts',
  ].join('\n');

  const rewritten = rewriteM3u8Manifest(
    m3u8,
    'https://live.dgn.net.tr/uludag/pkdwDihF.m3u8',
  );

  assert.match(
    rewritten,
    /URI="\/api\/proxy\?url=https%3A%2F%2Flive\.dgn\.net\.tr%2Fuludag%2Fkey\.bin"/,
  );
  assert.match(
    rewritten,
    /^\/api\/proxy\?url=https%3A%2F%2Flive\.dgn\.net\.tr%2Fuludag%2FpkdwDihF-945\.ts$/m,
  );
  assert.match(
    rewritten,
    /^\/api\/proxy\?url=https%3A%2F%2Flive\.dgn\.net\.tr%2Fuludag%2FpkdwDihF-946\.ts$/m,
  );
});

test('HTTP server serves static assets, enforces proxy SSRF allowlist, and returns live /api/webcams', async (t) => {
  const server = createAppServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  for (const [route, expectedContentType] of [
    ['/', 'text/html'],
    ['/styles.css', 'text/css'],
    ['/app.js', 'text/javascript'],
    ['/grid.js', 'text/javascript'],
    ['/vendor/hls.min.js', 'text/javascript'],
  ]) {
    const res = await fetch(`${baseUrl}${route}`);
    assert.equal(res.status, 200, `Expected 200 for ${route}`);
    assert.ok(
      (res.headers.get('content-type') || '').includes(expectedContentType),
      `Unexpected content-type for ${route}`,
    );
    await res.text();
  }

  // Path traversal guard
  const traversalRes = await fetch(`${baseUrl}/..%2Fpackage.json`);
  assert.equal(traversalRes.status, 403);

  // Live /api/webcams endpoint
  const apiRes = await fetch(`${baseUrl}/api/webcams`);
  assert.equal(apiRes.status, 200);
  const data = await apiRes.json();
  assert.equal(data.sourceUrl, 'https://www.uludaginfo.com/tr/webcam');
  assert.ok(typeof data.activeCount === 'number');
  assert.ok(Array.isArray(data.active));
  assert.equal(data.active.length, data.activeCount);
  assert.ok(data.activeCount > 0, 'Expected at least 1 active Uludağ webcam');
  assert.ok(data.active.every((cam) => cam.streamOnline === true && cam.streamUrl.startsWith('http')));
  assert.equal(data.allowedHosts, undefined);

  // Proxy SSRF rejection tests
  const ssrfHostRes = await fetch(
    `${baseUrl}/api/proxy?url=${encodeURIComponent('https://example.com/test.m3u8')}`,
  );
  assert.equal(ssrfHostRes.status, 403);

  const ssrfProtoRes = await fetch(
    `${baseUrl}/api/proxy?url=${encodeURIComponent('http://127.0.0.1/test.m3u8')}`,
  );
  assert.equal(ssrfProtoRes.status, 403);

  // Healthcheck endpoint
  const healthRes = await fetch(`${baseUrl}/healthz`);
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), { ok: true });
});
