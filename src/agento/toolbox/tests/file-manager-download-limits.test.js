import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConverterRegistry, FileManager } from '../file-manager.js';

const dirs = [];
function manager() {
  const dir = mkdtempSync(join(tmpdir(), 'fm-limits-'));
  dirs.push(dir);
  const fm = new FileManager({ converterRegistry: new ConverterRegistry(), allowedExtensions: new Set(['.txt']), maxFileSize: 10 });
  return { dir, download: () => fm.download('https://example.com/content', 'file.txt', { dir, maxSize: 1 }) };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('FileManager download limits', () => {
  it('cancels a stream that exceeds the real byte limit despite small metadata', async () => {
    const cancel = vi.fn();
    const body = new globalThis.ReadableStream({ start(c) { c.enqueue(new Uint8Array(8)); c.enqueue(new Uint8Array(8)); }, cancel });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body)));
    const { download, dir } = manager();
    expect(await download()).toMatchObject({ skipped: true, skipReason: expect.stringMatching(/too large/) });
    expect(cancel).toHaveBeenCalledOnce();
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each([9, 10])('keeps all %i bytes when the stream fits the limit', async (size) => {
    const bytes = Buffer.alloc(size, 'a');
    const body = new globalThis.ReadableStream({ start(c) { c.enqueue(bytes.subarray(0, 5)); c.enqueue(bytes.subarray(5)); c.close(); } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body)));
    const { download } = manager();
    const result = await download();
    expect(result.skipped).toBe(false);
    expect(readFileSync(result.localPath)).toEqual(bytes);
  });

  it.each(['headers', 'body'])('stops a stalled %s on the 30-second download deadline without writing a file', async (phase) => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    vi.stubGlobal('fetch', vi.fn(async (url, { signal }) => {
      if (!signal) return new Response('unbounded');
      const error = new globalThis.DOMException('Download timed out', 'TimeoutError');
      if (phase === 'headers') {
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          globalThis.queueMicrotask(() => controller.abort(error));
        });
      }
      return new Response(new globalThis.ReadableStream({ start(c) {
        c.enqueue(new Uint8Array(2));
        signal.addEventListener('abort', () => c.error(signal.reason), { once: true });
        globalThis.queueMicrotask(() => controller.abort(error));
      } }));
    }));
    const { download, dir } = manager();
    expect(await download()).toMatchObject({ skipped: true, skipReason: expect.stringMatching(/timed out/) });
    expect(timeout).toHaveBeenCalledWith(30_000);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('cancels an unsuccessful HTTP response without reading or writing its body', async () => {
    const cancel = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new globalThis.ReadableStream({ cancel }), { status: 403 })));
    const { download, dir } = manager();
    expect(await download()).toMatchObject({ skipped: true, skipReason: 'Download failed: HTTP 403' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(readdirSync(dir)).toEqual([]);
  });
});
