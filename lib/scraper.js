export const SOURCE_URL = 'https://www.uludaginfo.com/tr/webcam';

const CACHE_TTL_MS = 60_000;
const FETCH_TIMEOUT_MS = 15_000;

let cacheEntry = null;
let inFlightPromise = null;

/**
 * Extracts and parses all Next.js `self.__next_f.push([1,"..."])` string payloads
 * using an escape-aware character scanner.
 *
 * @param {string} html
 * @returns {string[]}
 */
function extractNextFlightChunks(html) {
  const chunks = [];
  const marker = 'self.__next_f.push([1,';
  let searchFrom = 0;

  while (searchFrom < html.length) {
    const markerIdx = html.indexOf(marker, searchFrom);
    if (markerIdx === -1) break;

    let pos = markerIdx + marker.length;
    while (pos < html.length && /\s/.test(html[pos])) {
      pos += 1;
    }

    if (html[pos] !== '"') {
      searchFrom = pos + 1;
      continue;
    }

    const openQuote = pos;
    pos += 1;
    let closeQuote = -1;

    while (pos < html.length) {
      const ch = html[pos];
      if (ch === '\\') {
        pos += 2;
        continue;
      }
      if (ch === '"') {
        closeQuote = pos;
        break;
      }
      pos += 1;
    }

    if (closeQuote === -1) {
      break;
    }

    const rawLiteral = html.slice(openQuote, closeQuote + 1);
    searchFrom = closeQuote + 1;

    if (!rawLiteral.includes('webcams')) {
      continue;
    }

    try {
      const decoded = JSON.parse(rawLiteral);
      if (typeof decoded === 'string') {
        chunks.push(decoded);
      }
    } catch {
      // Skip chunks that aren't valid JSON-encoded string literals
    }
  }

  return chunks;
}

/**
 * Extracts a balanced JSON array starting at `startIdx` (`[`) while respecting
 * JSON string quotes and backslash escapes.
 *
 * @param {string} text
 * @param {number} startIdx
 * @returns {string | null}
 */
function extractBalancedJsonArray(text, startIdx) {
  if (text[startIdx] !== '[') return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        return text.slice(startIdx, i + 1);
      }
    }
  }

  return null;
}

/**
 * Normalizes a raw webcam record from the Next.js RSC payload.
 *
 * @param {Record<string, unknown>} item
 */
function normalizeWebcam(item) {
  const slug = String(item.slug || item.id || '').trim();
  return {
    id: String(item.id || slug),
    slug,
    name: String(item.name || slug || 'Uludağ Kamera').trim(),
    description: typeof item.description === 'string' ? item.description.trim() : '',
    streamUrl: typeof item.streamUrl === 'string' ? item.streamUrl.trim() : '',
    snapshotUrl: typeof item.snapshotUrl === 'string' ? item.snapshotUrl.trim() : '',
    streamOnline: Boolean(item.streamOnline),
    streamCheckedAt: typeof item.streamCheckedAt === 'string' ? item.streamCheckedAt : null,
  };
}

/**
 * Parses webcam records from the HTML of `https://www.uludaginfo.com/tr/webcam`.
 *
 * @param {string} html
 * @returns {{ all: ReturnType<typeof normalizeWebcam>[], active: ReturnType<typeof normalizeWebcam>[] }}
 */
export function parseWebcamsFromHtml(html) {
  if (typeof html !== 'string' || !html.trim()) {
    throw new Error('Webcam source HTML is empty.');
  }

  const chunks = extractNextFlightChunks(html);

  for (const chunk of chunks) {
    let idx = 0;
    while (idx < chunk.length) {
      const keyIdx = chunk.indexOf('"webcams":', idx);
      if (keyIdx === -1) break;

      let arrayStart = keyIdx + '"webcams":'.length;
      while (arrayStart < chunk.length && /\s/.test(chunk[arrayStart])) {
        arrayStart += 1;
      }

      if (chunk[arrayStart] !== '[') {
        idx = keyIdx + 10;
        continue;
      }

      const arrayText = extractBalancedJsonArray(chunk, arrayStart);
      if (!arrayText) {
        idx = arrayStart + 1;
        continue;
      }

      try {
        const parsed = JSON.parse(arrayText);
        if (Array.isArray(parsed)) {
          const all = parsed
            .filter((entry) => entry && typeof entry === 'object')
            .map(normalizeWebcam);
          const active = all.filter(
            (cam) => cam.streamOnline && /^https?:\/\//i.test(cam.streamUrl),
          );
          return { all, active };
        }
      } catch {
        // Keep scanning if a malformed match appeared
      }

      idx = arrayStart + 1;
    }
  }

  throw new Error('Could not find webcams payload in source HTML.');
}

/**
 * Derives unique stream hostnames for safe CORS proxy allowlisting.
 *
 * @param {ReturnType<typeof normalizeWebcam>[]} webcams
 * @returns {string[]}
 */
function collectAllowedHosts(webcams) {
  const hosts = new Set();
  for (const cam of webcams) {
    if (!cam.streamUrl) continue;
    try {
      const parsed = new URL(cam.streamUrl);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        hosts.add(parsed.hostname.toLowerCase());
      }
    } catch {
      // Ignore invalid URLs
    }
  }
  return Array.from(hosts);
}

/**
 * Finds the most recent `streamCheckedAt` timestamp across webcams.
 *
 * @param {ReturnType<typeof normalizeWebcam>[]} webcams
 * @returns {string | null}
 */
function getLatestCheckedAt(webcams) {
  let latest = null;
  for (const cam of webcams) {
    if (!cam.streamCheckedAt) continue;
    if (!latest || cam.streamCheckedAt > latest) {
      latest = cam.streamCheckedAt;
    }
  }
  return latest;
}

/**
 * Fetches and caches active Uludağ webcams from uludaginfo.com.
 *
 * @param {{ forceRefresh?: boolean }} [options]
 */
export async function fetchWebcams({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && cacheEntry && now - cacheEntry.cachedAtMs < CACHE_TTL_MS) {
    return { ...cacheEntry.data, stale: false };
  }

  if (inFlightPromise && !forceRefresh) {
    return inFlightPromise;
  }

  const runFetch = async () => {
    try {
      const response = await fetch(SOURCE_URL, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8',
          Accept: 'text/html,application/xhtml+xml',
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });

      if (!response.ok) {
        throw new Error(`Upstream returned HTTP ${response.status}`);
      }

      const html = await response.text();
      const { all, active } = parseWebcamsFromHtml(html);
      const data = {
        sourceUrl: SOURCE_URL,
        fetchedAt: new Date().toISOString(),
        checkedAt: getLatestCheckedAt(all),
        allCount: all.length,
        activeCount: active.length,
        active,
        allowedHosts: collectAllowedHosts(all),
      };

      cacheEntry = {
        cachedAtMs: Date.now(),
        data,
      };

      return { ...data, stale: false };
    } catch (error) {
      if (cacheEntry) {
        return { ...cacheEntry.data, stale: true };
      }
      throw error;
    } finally {
      inFlightPromise = null;
    }
  };

  const promise = runFetch();
  if (!forceRefresh) {
    inFlightPromise = promise;
  }
  return promise;
}
