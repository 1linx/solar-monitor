import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getLive } from '#lib/server/live.ts';

/**
 * Server-Sent Events: pushes the latest reading whenever the collector writes a new one.
 * `?once=1` returns the same payload as plain JSON: the page's fallback when the stream stalls.
 */
export const GET: RequestHandler = ({ request, url }) => {
  if (url.searchParams.has('once')) {
    return json(getLive(), { headers: { 'cache-control': 'no-store' } });
  }

  let interval: ReturnType<typeof setInterval> | undefined;
  let lastKey = '';
  let lastSent = 0;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      const push = (s: string) => controller.enqueue(enc.encode(s));
      const send = () => {
        try {
          const p = getLive();
          const top = p.control.log[0];
          const key = `${p.snapshot?.ts ?? 0}|${p.collector.connection}|${p.collector.lastErrorAt}|${p.collector.backlog}|${top?.id}:${top?.status}|${p.control.reportedAt}`;
          // push on change, and at least every 15 s so the client's "updated Xs ago" and staleness stay honest
          if (key !== lastKey || Date.now() - lastSent > 15_000) {
            push(`data: ${JSON.stringify(p)}\n\n`);
            lastKey = key;
            lastSent = Date.now();
          }
        } catch (e) {
          push(`event: failure\ndata: ${JSON.stringify((e as Error).message)}\n\n`);
        }
      };
      send();
      interval = setInterval(send, 1000);
      request.signal.addEventListener('abort', () => {
        clearInterval(interval);
        try {
          controller.close();
        } catch {}
      });
    },
    cancel() {
      clearInterval(interval);
    },
  });

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no', // stop nginx buffering the stream
      // Already "encoded", so Caddy's `encode` (and other compressing proxies) pass it through unbuffered.
      'content-encoding': 'identity',
    },
  });
};
