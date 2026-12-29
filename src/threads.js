const MAX_HTML_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 4;

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1',
};

export function mediaURL(value) {
  if (typeof value !== 'string' || value.length > 8192) return null;
  try {
    const u = new URL(value);
    if (u.href.length <= 8192 && u.protocol === 'https:' && !u.username && !u.password && !u.port &&
        /(^|\.)(cdninstagram\.com|fbcdn\.net|threads\.net|threads\.com)$/.test(u.hostname)) {
      return u.href;
    }
  } catch {}
  return null;
}

function isThreadsPageURL(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port &&
      /^(?:(?:www|m)\.)?threads\.(?:net|com)$/.test(u.hostname);
  } catch {
    return false;
  }
}

function pickBestCandidate(candidates) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  let best = null, bestArea = -1;
  for (const c of candidates) {
    const url = mediaURL(c?.url);
    if (!url) continue;
    const area = (Number(c.width) || 0) * (Number(c.height) || 0);
    if (area > bestArea) {
      bestArea = area;
      best = url;
    }
  }
  return best;
}

function pickBestVideo(versions) {
  if (!Array.isArray(versions) || !versions.length) return null;
  let best = null, bestScore = -1;
  for (const v of versions) {
    const url = mediaURL(v?.url);
    if (!url) continue;
    const area = (Number(v.width) || 0) * (Number(v.height) || 0);
    const typeBonus = v.type === 101 ? 10 : (v.type === 102 ? 5 : 0);
    const score = area * 100 + typeBonus;
    if (score > bestScore) {
      bestScore = score;
      best = url;
    }
  }
  return best;
}

export function extractPostMedia(post) {
  if (!post || typeof post !== 'object') return [];
  const items = new Map();
  function add(url, type) {
    const clean = mediaURL(url);
    if (clean && !items.has(clean) && items.size < 40) items.set(clean, { type, url: clean });
  }

  if (Array.isArray(post.carousel_media) && post.carousel_media.length > 0) {
    for (const slide of post.carousel_media) {
      if (!slide || typeof slide !== 'object') continue;
      const vid = pickBestVideo(slide.video_versions);
      if (vid) {
        add(vid, 'video');
      } else {
        const img = pickBestCandidate(slide.image_versions2?.candidates);
        if (img) add(img, 'image');
      }
    }
  } else {
    const vid = pickBestVideo(post.video_versions);
    const img = pickBestCandidate(post.image_versions2?.candidates);
    if (vid) {
      add(vid, 'video');
      if (img) add(img, 'cover');
    } else if (img) {
      add(img, 'image');
    }
  }

  if (![...items.values()].some(i => i.type !== 'cover')) return [];
  return [...items.values()];
}

function findPostInObject(root, targetCode) {
  let fallback = null;
  const stack = [root];
  let steps = 0;
  while (stack.length && steps < 50000) {
    steps++;
    const obj = stack.pop();
    if (!obj || typeof obj !== 'object') continue;
    if (Array.isArray(obj)) {
      for (let i = obj.length - 1; i >= 0; i--) stack.push(obj[i]);
      continue;
    }
    if (typeof obj.code === 'string' &&
        (obj.video_versions || obj.image_versions2 || obj.carousel_media || obj.caption || obj.text_post_app_info)) {
      if (targetCode && obj.code === targetCode) return obj;
      if (!targetCode && !fallback) fallback = obj;
    }
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (v && typeof v === 'object') stack.push(v);
    }
  }
  return fallback;
}

function decodeHtmlAttr(str) {
  return String(str || '')
    .replaceAll('&amp;', '&')
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>');
}

function extractMetaFallback(html) {
  const items = new Map();
  const add = (raw, type) => {
    const url = mediaURL(decodeHtmlAttr(raw));
    if (url && !items.has(url)) items.set(url, { type, url });
  };
  for (const m of html.matchAll(/<meta[^>]+property=["']og:video(?::secure_url)?["'][^>]+content=["']([^"']+)["'][^>]*>/gi)) {
    add(m[1], 'video');
  }
  for (const m of html.matchAll(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:video(?::secure_url)?["'][^>]*>/gi)) {
    add(m[1], 'video');
  }
  const hasVideo = items.size > 0;
  for (const m of html.matchAll(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["'][^>]*>/gi)) {
    const u = decodeHtmlAttr(m[1]);
    if (!/static\.cdninstagram\.com|rsrc\.php|t51\.2885-19|\/s(?:150x150|320x320)\//i.test(u)) add(u, hasVideo ? 'cover' : 'image');
  }
  const descMatch = html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i);
  const title = descMatch ? decodeHtmlAttr(descMatch[1]).slice(0, 200) : '';
  const list = [...items.values()];
  if (!list.some(i => i.type !== 'cover')) return null;
  return { items: list, title };
}

export function extractFromHtml(html, targetCode = null) {
  const scriptRegex = /<script[^>]*type=["']application\/json["'][^>]*data-sjs[^>]*>([\s\S]*?)<\/script>/gi;
  let post = null;
  for (const m of html.matchAll(scriptRegex)) {
    if (targetCode && !m[1].includes(targetCode)) continue;
    let json;
    try { json = JSON.parse(m[1]); } catch { continue; }
    const found = findPostInObject(json, targetCode);
    if (found) {
      post = found;
      break;
    }
  }
  if (post) {
    if (post.user?.is_private) return null;
    const items = extractPostMedia(post);
    if (items.length) {
      const caption = String(post.caption?.text || '').trim();
      const author = post.user?.username ? '@' + post.user.username : '';
      return { items, title: (caption || author).slice(0, 200) };
    }
    return null;
  }
  return extractMetaFallback(html);
}

async function readBoundedText(res) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0, text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_HTML_BYTES) {
        await reader.cancel();
        break;
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

export async function parse(link, send = fetch) {
  let currentUrl = link.url;
  let targetCode = link.code || null;
  let res;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isThreadsPageURL(currentUrl)) throw new Error('invalid redirect target');
    res = await send(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(25000),
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!loc) throw new Error('upstream unavailable');
      currentUrl = new URL(loc, currentUrl).href;
      const m = currentUrl.match(/\/(?:post|t)\/([\w-]{5,40})/);
      if (m) targetCode = m[1];
      continue;
    }
    break;
  }

  if (!res || !res.ok) throw new Error('upstream unavailable');
  const html = await readBoundedText(res);
  return extractFromHtml(html, targetCode);
}
