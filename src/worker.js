import { createBlocklist } from './blocklist.js';
import { logParse } from './parse-log.js';
import { threadsLink } from '../public/link.js';
import { ipLimitKey } from './ip.js';
import { parse, mediaURL } from './threads.js';
import { signFiles, verifyFile } from './file-token.js';
import { createLiveChat } from './live-chat.js';
import { createD1Quota } from './quota-d1.js';

const checkBlocklist = createBlocklist();
const chat = createLiveChat('threads', {checkBlocklist});
function isBlocked(request, env) {
  const headers = request.headers;
  return checkBlocklist(env.PARSE_DB, headers.get('CF-Connecting-IP'),
    headers.get('X-Device-Id')?.slice(0,36), headers.get('X-Device-Fp'));
}
const reply = (data, status = 200) => Response.json(data, {status, headers:{'Cache-Control':'no-store'}});
const fail = (error, status) => reply({error}, status);

// BEGIN shared/backend/media-range.js
// A decompressed 206 or an unrelated slice cannot be appended to a local file.
// Accept a shorter prefix of the requested interval (some CDNs cap each part).
function validMediaPart(response, request) {
  const headers = response.headers;
  if ((headers.get('Content-Encoding') || 'identity').toLowerCase() !== 'identity') return false;
  const actual = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(headers.get('Content-Range') || '');
  const wanted = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.get('Range') || '');
  if (!actual || !wanted || !(wanted[1] || wanted[2])) return false;
  const start = Number(actual[1]), end = Number(actual[2]);
  const total = actual[3] === '*' ? null : Number(actual[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return false;
  if (total !== null && (!Number.isSafeInteger(total) || end >= total)) return false;
  const length = headers.get('Content-Length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) !== end - start + 1)) return false;
  if (wanted[1]) return start === Number(wanted[1]) && (!wanted[2] || end <= Number(wanted[2]));
  return total !== null && start === Math.max(0, total - Number(wanted[2])) && end === total - 1;
}
// END shared/backend/media-range.js

async function download(request, target, save) {
  const url = mediaURL(target);
  if (!url) return fail('下载链接已过期，请重新解析。',410);
  const headers = {'Accept-Encoding':'identity'};
  const range = request.headers.get('Range');
  if (range && /^bytes=(?:\d+-\d*|-\d+)$/.test(range)) headers.Range = range;
  const ifRange = request.headers.get('If-Range');
  if (headers.Range && ifRange && ifRange.length <= 512) headers['If-Range'] = ifRange;
  // Bound connection/header latency without cutting off a long streaming transfer.
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 15000);
  let res;
  try {
    const signal = request.signal && AbortSignal.any
      ? AbortSignal.any([request.signal, timeout.signal]) : timeout.signal;
    res = await fetch(url,{headers,redirect:'manual',signal});
  } finally { clearTimeout(timer); }
  if (res.status === 416) {
    await res.body?.cancel().catch(()=>{});
    const denied = new Headers({'Cache-Control':'no-store'});
    if (res.headers.has('content-range')) denied.set('Content-Range',res.headers.get('content-range'));
    return new Response(null,{status:416,headers:denied});
  }
  const type = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const ext = new Map([['image/jpeg','jpg'],['image/webp','webp'],['image/png','png'],
    ['image/avif','avif'],['video/mp4','mp4'],['video/webm','webm'],['video/quicktime','mov']]).get(type);
  if (![200,206].includes(res.status) || !ext || !res.body || (res.status === 206 && !validMediaPart(res, request))) {
    await res.body?.cancel().catch(()=>{});
    return fail('下载失败，请打开原文件保存。',502);
  }
  const out = new Headers({'Content-Type':type,'X-Content-Type-Options':'nosniff',
    'Cache-Control':'private, no-store','Cross-Origin-Resource-Policy':'same-origin'});
  if (res.status === 206) out.set('Content-Range',res.headers.get('content-range'));
  for (const name of ['content-length','accept-ranges','etag','last-modified']) {
    if (res.headers.has(name)) out.set(name,res.headers.get(name));
  }
  if (save) out.set('Content-Disposition','attachment; filename="threads-'+Date.now()+'.'+ext+'"');
  if ((res.headers.get('content-encoding') || 'identity').toLowerCase() !== 'identity') {
    for (const key of ['etag','last-modified','content-length','accept-ranges']) out.delete(key);
  }
  return new Response(res.body,{status:res.status,headers:out});
}

async function readBody(request) {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = '', bytes = 0;
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 16384) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, {stream:true});
  }
  try { return JSON.parse(text + decoder.decode()); } catch { return null; }
}

async function handle(request, env, ctx) {
  const u = new URL(request.url);
  if (u.pathname === '/api/turnstile-key' && request.method === 'GET') {
    const siteKey = env.TURNSTILE_SITE_KEY || '';
    return reply({ok: !!siteKey && !!env.TURNSTILE_SECRET_KEY, siteKey});
  }
  if (u.pathname.startsWith('/api/chat/') || u.pathname.startsWith('/api/pet/')) {
    return (await chat.handle(request, env)) ?? fail('请求无效。', 404);
  }
  const ip = ipLimitKey(request.headers.get('CF-Connecting-IP'));
  if (!ip) return fail('无法确认客户端地址，请稍后再试。',503);
  if (u.pathname.startsWith('/api/file/') && request.method === 'GET') {
    const id = u.pathname.slice('/api/file/'.length);
    const target = await verifyFile(env, u.origin, id);
    if (target && await isBlocked(request,env)) return fail('访问受限。',403);
    const response = await download(request, target, u.searchParams.has('save'));
    if (response.status === 416) return response;
    if (!response.ok) return new Response((await response.json()).error, {status:response.status,headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}});
    return response;
  }
  const quota = env.PARSE_DB?.prepare && env.PARSE_DB?.batch ? createD1Quota(env.PARSE_DB, env) : null;
  const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(ip));
  const client = btoa(String.fromCharCode(...new Uint8Array(digest)));
  const siteKey = env.TURNSTILE_SITE_KEY || '';
  // 与其他解析站一致：人机验证 fail-closed，两个 Turnstile 密钥没配齐就拒绝解析。
  const verified = !!siteKey && !!env.TURNSTILE_SECRET_KEY;
  const ready = !!env.THREADS_FILE_SECRET && verified && !!quota?.configured;
  if (u.pathname === '/api/status' && request.method === 'GET') {
    if (!quota) return reply({ ready: false, siteKey, error: '解析服务尚未配置。' }, 503);
    return reply({...await quota.status(client), siteKey, ready});
  }
  if (u.pathname !== '/api/parse' || request.method !== 'POST') return fail('请求无效。',404);
  if (request.headers.get('Origin') !== u.origin) return fail('请在本站提交链接。',403);
  if (!/^application\/json(;|$)/i.test(request.headers.get('Content-Type') || '') ||
      Number(request.headers.get('Content-Length')) > 16384) {
    return fail('请粘贴完整的作品链接。',400);
  }
  const body = await readBody(request);
  const link = threadsLink(body?.url);
  if (!link) return fail('请输入 Threads 公开帖子链接。',400);
  if (!ready) return fail('解析服务尚未配置。',503);
  if (await isBlocked(request,env)) return fail('访问受限。',403);
  {
    if (typeof body.token !== 'string' || !body.token || body.token.length > 2048) return fail('请先完成人机验证。',403);
    let v;
    try {
      const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify',{
        method:'POST', redirect: 'manual',body:new URLSearchParams({secret:env.TURNSTILE_SECRET_KEY,response:body.token,
          remoteip:request.headers.get('CF-Connecting-IP') || ''}), signal:AbortSignal.timeout(10000)
      });
      if (!res.ok) return fail('验证服务暂时不可用，请稍后再试。',503);
      v = await res.json();
    } catch { return fail('验证服务暂时不可用，请稍后再试。',503); }
    if (v?.success !== true || v.hostname !== u.hostname || v.action !== 'parse') return fail('验证失败，请重试。',403);
  }
  const slot = await quota.reserve(client);
  if (slot.error) return fail(slot.error,429);
  let response;
  try { response = await parseAdmitted(request,env,ctx,link,quota,client,slot); }
  finally { logParse(request, env, ctx, link.url, response?.status ?? 502); }
  return response;
}

async function parseAdmitted(request,env,ctx,link,quota,client,slot) {
  let data, items;
  try {
    data = await parse(link);
    if (data) items = await signFiles(env, new URL(request.url).origin, data.items);
  } finally {
    if (!items) await quota.release(client,slot.token);
  }
  if (!data) return fail('没有可下载的媒体，请检查帖子是否公开或是否包含图片/视频。',422);
  return reply({title:data.title, ...await quota.success(client,slot.token), items});
}
export default {
  async fetch(request,env,ctx) {
    try { return await handle(request,env,ctx); }
    catch { return fail('服务暂时不可用，请稍后再试。',502); }
  }
};
