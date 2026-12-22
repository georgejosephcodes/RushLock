import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';

const PATH = '/__sim/checkout';
const MAX_BUYERS = 500;
const MAX_CONCURRENCY = 200;

type Job = { itemId: string; concurrency: number; buyers: { userId: string; key: string }[] };

/**
 * A browser opens about six HTTP/1.1 connections per host, so it cannot create a real burst.
 * This development-only endpoint sends the checkouts from Node and streams one JSON line
 * when each request leaves and one when its answer arrives. It does not exist in builds.
 */
export function checkoutRelay(target: string): Plugin {
  return {
    name: 'rushlock-checkout-relay',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(PATH, (req, res) => {
        handle(target, req, res).catch((error: Error) => {
          if (!res.headersSent) res.statusCode = 400;
          res.end(JSON.stringify({ error: error.message }));
        });
      });
    },
  };
}

async function handle(target: string, req: IncomingMessage, res: ServerResponse) {
  const { origin, host } = req.headers;
  if (req.method !== 'POST' || !origin || new URL(origin).host !== host) {
    res.statusCode = 403;
    res.end(JSON.stringify({ error: 'Only this page can start a simulation.' }));
    return;
  }

  const job = parseJob(await readBody(req));
  const cancel = new AbortController();
  res.on('close', () => cancel.abort());
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Cache-Control', 'no-store');

  const start = performance.now();
  const emit = (line: object) => {
    if (!res.destroyed) res.write(`${JSON.stringify(line)}\n`);
  };

  let next = 0;
  const worker = async () => {
    while (next < job.buyers.length && !cancel.signal.aborted) {
      const n = next++;
      const { userId, key } = job.buyers[n];
      const sentAt = performance.now();
      emit({ n, sentAt: sentAt - start });
      try {
        const answer = await fetch(`${target}/api/orders/checkout`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Idempotency-Key': key,
            'x-dev-user-id': userId,
          },
          body: JSON.stringify({ itemId: job.itemId }),
          signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(30_000)]),
        });
        const text = await answer.text();
        emit({ n, ms: performance.now() - sentAt, status: answer.status, body: parseJson(text) });
      } catch {
        emit({ n, ms: performance.now() - sentAt, status: 0, body: null });
      }
    }
  };
  await Promise.all(Array.from({ length: job.concurrency }, worker));
  res.end();
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseJob(text: string): Job {
  const job = parseJson(text) as Job | null;
  const valid =
    job &&
    /^[0-9a-f-]{36}$/i.test(job.itemId) &&
    Number.isInteger(job.concurrency) &&
    job.concurrency >= 1 &&
    job.concurrency <= MAX_CONCURRENCY &&
    Array.isArray(job.buyers) &&
    job.buyers.length >= 1 &&
    job.buyers.length <= MAX_BUYERS &&
    job.buyers.every((buyer) => /^[\w-]{1,64}$/.test(buyer?.userId) && /^[\w-]{1,128}$/.test(buyer?.key));
  if (!valid) throw new Error('The simulation request is not valid.');
  return job;
}

async function readBody(req: IncomingMessage) {
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 200_000) throw new Error('The simulation request is too large.');
  }
  return text;
}
