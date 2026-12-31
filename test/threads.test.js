import test from 'node:test';
import assert from 'node:assert/strict';
import { threadsLink } from '../public/link.js';
import { mediaURL, extractPostMedia, extractFromHtml, parse } from '../src/threads.js';
import { signFiles, verifyFile } from '../src/file-token.js';

test('threadsLink normalizes threads.com, threads.net, /t/, /share/, and share text', () => {
  assert.deepEqual(threadsLink('看看这个 https://www.threads.net/@zuck/post/DhBo9uzkuuy?xmt=AQFo123！'), {
    code: 'DhBo9uzkuuy',
    user: 'zuck',
    url: 'https://www.threads.com/@zuck/post/DhBo9uzkuuy',
  });
  assert.deepEqual(threadsLink('https://threads.com/@zuck/post/DhD-7YKEjlC/media'), {
    code: 'DhD-7YKEjlC',
    user: 'zuck',
    url: 'https://www.threads.com/@zuck/post/DhD-7YKEjlC',
  });
  assert.deepEqual(threadsLink('https://www.threads.com/t/DhBo9uzkuuy'), {
    code: 'DhBo9uzkuuy',
    user: null,
    url: 'https://www.threads.com/t/DhBo9uzkuuy',
  });
  assert.deepEqual(threadsLink('https://www.threads.com/share/AbC123_xy'), {
    share: true,
    code: null,
    user: null,
    url: 'https://www.threads.com/share/AbC123_xy',
  });
  assert.equal(threadsLink('https://www.instagram.com/p/DhBo9uzkuuy/'), null);
  assert.equal(threadsLink('http://www.threads.com/@zuck/post/DhBo9uzkuuy'), null);
  assert.equal(threadsLink('https://evil-threads.com/@zuck/post/DhBo9uzkuuy'), null);
});

test('mediaURL restricts to Meta/Threads HTTPS CDN domains', () => {
  assert.ok(mediaURL('https://scontent-nrt1-1.cdninstagram.com/o1/v/t16/video.mp4'));
  assert.ok(mediaURL('https://scontent.xx.fbcdn.net/v/t51/photo.jpg'));
  assert.equal(mediaURL('http://scontent.cdninstagram.com/a.jpg'), null);
  assert.equal(mediaURL('https://evil.example.com/a.mp4'), null);
  assert.equal(mediaURL('https://user:pass@scontent.cdninstagram.com/a.jpg'), null);
});

test('extractPostMedia handles video, single image, carousel, and text-only posts', () => {
  const videoItems = extractPostMedia({
    video_versions: [
      { type: 102, width: 640, height: 480, url: 'https://scontent.cdninstagram.com/v/low.mp4' },
      { type: 101, width: 960, height: 720, url: 'https://scontent.cdninstagram.com/v/hd.mp4' },
    ],
    image_versions2: {
      candidates: [
        { width: 320, height: 240, url: 'https://scontent.cdninstagram.com/v/sm.jpg' },
        { width: 960, height: 720, url: 'https://scontent.cdninstagram.com/v/cover.jpg' },
      ],
    },
  });
  assert.deepEqual(videoItems, [
    { type: 'video', url: 'https://scontent.cdninstagram.com/v/hd.mp4' },
    { type: 'cover', url: 'https://scontent.cdninstagram.com/v/cover.jpg' },
  ]);

  const carouselItems = extractPostMedia({
    carousel_media: [
      { image_versions2: { candidates: [{ width: 1440, height: 1440, url: 'https://scontent.cdninstagram.com/v/1.jpg' }] } },
      { video_versions: [{ type: 101, width: 720, height: 1280, url: 'https://scontent.cdninstagram.com/v/2.mp4' }] },
    ],
  });
  assert.deepEqual(carouselItems, [
    { type: 'image', url: 'https://scontent.cdninstagram.com/v/1.jpg' },
    { type: 'video', url: 'https://scontent.cdninstagram.com/v/2.mp4' },
  ]);

  assert.deepEqual(extractPostMedia({ caption: { text: 'just text' } }), []);
});

test('extractFromHtml parses data-sjs payload and rejects private accounts', () => {
  const payload = {
    require: [[{
      post: {
        code: 'DhBo9uzkuuy',
        user: { username: 'zuck', is_private: false },
        caption: { text: 'Hello Threads' },
        image_versions2: { candidates: [{ width: 1080, height: 1080, url: 'https://scontent.cdninstagram.com/v/hi.jpg' }] },
      },
    }]],
  };
  const html = `<html><script type="application/json" data-sjs>${JSON.stringify(payload)}</script></html>`;
  const res = extractFromHtml(html, 'DhBo9uzkuuy');
  assert.deepEqual(res, {
    title: 'Hello Threads',
    items: [{ type: 'image', url: 'https://scontent.cdninstagram.com/v/hi.jpg' }],
  });

  const privHtml = html.replace('"is_private":false', '"is_private":true');
  assert.equal(extractFromHtml(privHtml, 'DhBo9uzkuuy'), null);
});

test('signFiles and verifyFile roundtrip and reject tampering', async () => {
  const env = { THREADS_FILE_SECRET: 'test-secret-key-1234567890' };
  const origin = 'https://threadsjiexi.xiweiniboss.workers.dev';
  const signed = await signFiles(env, origin, [{ type: 'video', url: 'https://scontent.cdninstagram.com/v/a.mp4' }]);
  assert.equal(await verifyFile(env, origin, signed[0].id), 'https://scontent.cdninstagram.com/v/a.mp4');
  assert.equal(await verifyFile(env, 'https://other.example', signed[0].id), null);
  assert.equal(await verifyFile(env, origin, signed[0].id + 'x'), null);
});

test('parse follows valid Threads redirects and rejects off-domain redirects', async () => {
  const link = threadsLink('https://www.threads.com/t/DhBo9uzkuuy');
  const html = '<script type="application/json" data-sjs>' + JSON.stringify({
    code: 'DhBo9uzkuuy',
    user: { username: 'zuck' },
    caption: { text: 'Redirected' },
    image_versions2: { candidates: [{ width: 1000, height: 1000, url: 'https://scontent.cdninstagram.com/v/ok.jpg' }] },
  }) + '</script>';
  let calls = 0;
  const mockSend = async (url) => {
    calls++;
    if (calls === 1) return new Response(null, { status: 302, headers: { location: 'https://www.threads.com/@zuck/post/DhBo9uzkuuy' } });
    return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
  };
  const out = await parse(link, mockSend);
  assert.equal(out.title, 'Redirected');
  assert.equal(out.items.length, 1);

  await assert.rejects(
    parse(link, async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } })),
    /invalid redirect target/
  );
});

test('signed media refuses an encoded or mismatched partial response', async t => {
  const { default: worker } = await import('../src/worker.js');
  const env = { THREADS_FILE_SECRET: 'local-only-fixture' };
  const origin = 'https://site.test';
  const [file] = await signFiles(env, origin, [{ type:'video', url:'https://scontent.cdninstagram.com/v/a.mp4' }]);
  const read = () => worker.fetch(new Request(origin + '/api/file/' + file.id, {
    headers:{'CF-Connecting-IP':'192.0.2.50', Range:'bytes=5-8'},
  }), env, {});
  const upstream = t.mock.method(globalThis, 'fetch');
  for (const [headers, status] of [
    [{ 'Content-Range':'bytes 5-8/9', 'Content-Encoding':'br' }, 502],
    [{ 'Content-Range':'bytes 1-4/9' }, 502],
    [{ 'Content-Range':'bytes 5-8/9' }, 206],
  ]) {
    upstream.mock.mockImplementation(async () => new Response('data', {
      status:206, headers:{ 'Content-Type':'video/mp4', ...headers },
    }));
    const result = await read();
    assert.equal(result.status, status);
    if (status === 206) assert.equal(await result.text(), 'data');
  }
});

test('分享文案紧贴链接时保留作品地址，完整校验域名', () => {
  const link = 'https://www.threads.com/@zuck/post/DhBo9uzkuuy';
  for (const text of ['分享【' + link + '】，点击打开。', '《' + link + '》', '看 ' + link + '；分享']) {
    assert.equal(threadsLink(text)?.url, link);
  }
  assert.equal(threadsLink(link.replace('.com/', '.com。example.org/')), null);
});
