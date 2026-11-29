import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { chunkMedicalSpeech, prosodicSpeech } from '../lib/voice/medical-speech.ts';

const originalFetch = globalThis.fetch;
const source = (await readFile(new URL('../app/api/live-class/speak/route.ts', import.meta.url), 'utf8')).replace(/^import .*\n/gm, '');
async function loadRoute(t, fetcher, authenticated = true) {
  const key = '__audio' + Math.random().toString(36).slice(2);
  globalThis[key] = { NextResponse: Response, chunkMedicalSpeech, prosodicSpeech,
    createClient: async () => ({ auth: { getUser: async () => ({ data: { user: authenticated ? { id: 'test-user' } : null } }) } }) };
  const previous = process.env.DEEPGRAM_API_KEY;
  process.env.DEEPGRAM_API_KEY = 'synthetic-test-key';
  t.after(() => { if (previous === undefined) delete process.env.DEEPGRAM_API_KEY; else process.env.DEEPGRAM_API_KEY = previous; });
  t.mock.method(globalThis, 'fetch', fetcher);
  const loaded = await import('data:text/javascript;base64,' + Buffer.from(`const {NextResponse,chunkMedicalSpeech,prosodicSpeech,createClient}=globalThis['${key}'];\n` + stripTypeScriptTypes(source)).toString('base64'));
  delete globalThis[key];
  return () => loaded.POST(new Request('https://classroom.example/api/live-class/speak', { method: 'POST', body: JSON.stringify({ text: 'Cells enlarge to increase organ function.', mode: 'max_hours', voiceModel: 'max_hours:male' }) }));
}
async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return 'http://127.0.0.1:' + server.address().port;
}
test('compressed upstream MP3 survives a real HTTP proxy and client fetch without double decompression', async t => {
  const bytes = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(4096, 7)]), compressed = gzipSync(bytes);
  const upstream = await listen(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'audio/mpeg', 'content-encoding': 'gzip', 'content-length': compressed.length, 'dg-request-id': 'test-request' });
    response.end(compressed);
  });
  const POST = await loadRoute(t, (_url, init) => originalFetch(upstream, init));
  const proxy = await listen(t, async (_request, response) => {
    const result = await POST(); response.writeHead(result.status, Object.fromEntries(result.headers));
    response.end(Buffer.from(await result.arrayBuffer()));
  });
  const response = await originalFetch(proxy);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.equal(response.headers.get('content-encoding'), null);
  assert.equal(response.headers.get('dg-char-count'), '41');
});
test('upstream transport and origin headers are not forwarded to the browser', async t => {
  const POST = await loadRoute(t, async (_url, init) => {
    assert.match(_url, /^https:\/\/api\.deepgram\.com\/v1\/speak\?/);
    assert.equal(new URL(_url).searchParams.get('encoding'), 'mp3');
    assert.equal(new URL(_url).searchParams.get('bit_rate'), '32000');
    assert.equal(JSON.parse(init.body).text, 'Cells enlarge to increase organ function.');
    return new Response(Buffer.from('ID3audio'), { headers: { 'content-type': 'audio/mpeg', 'connection': 'keep-alive', 'transfer-encoding': 'chunked', 'content-encoding': 'br', 'content-length': '2', 'access-control-allow-origin': 'https://api.deepgram.com' } });
  });
  const response = await POST(); assert.equal(response.status, 200);
  for (const header of ['connection','transfer-encoding','content-encoding','access-control-allow-origin']) assert.equal(response.headers.get(header), null);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(await response.text(), 'ID3audio');
});
test('a broken upstream body returns a structured error before committing HTTP 200', async t => {
  const POST = await loadRoute(t, async () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('connection reset')); } }), { headers: { 'content-type': 'audio/mpeg' } }));
  const response = await POST(); assert.equal(response.status, 502); assert.ok((await response.json()).error);
});
test('oversized audio is cancelled at the bounded short-passage limit', async t => {
  let cancelled = false;
  const POST = await loadRoute(t, async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(1024 * 1024 + 1)); }, cancel() { cancelled = true; } }), { headers: { 'content-type': 'audio/mpeg' } }));
  const response = await POST(); assert.equal(response.status, 502); assert.ok(cancelled);
});
test('unauthenticated requests never reach the voice provider', async t => {
  const POST = await loadRoute(t, () => assert.fail('Unauthenticated synthesis must not reach the provider'), false);
  assert.equal((await POST()).status, 401);
});
