import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

/**
 * The pane's half of `POST /wiki/review`.
 *
 * `client/wiki-client.js` ships as one lazy-CJS factory exporting only
 * `apply`/`inject`, so the fetching layer has no import surface: this suite
 * slices the fetch + face section out of the bundle and evaluates it against a
 * fake `fetch` and a fake action table. Two things are worth pinning here,
 * because both fail silently in a browser:
 *
 *  - the `content-type: application/json` header (without it the route answers
 *    415 — the header *is* the cross-origin fence);
 *  - the refetch after a batch (pages and edges are written server-side, and the
 *    pane only shows them if it asks again).
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const bundle = readFileSync(join(root, 'client', 'wiki-client.js'), 'utf8');

interface FakeAction {
  (tabId: string, ...rest: unknown[]): void;
}

interface Harness {
  face: (sessionId: string, actions: Record<string, FakeAction>) => {
    start(tabId: string, signal: AbortSignal): void;
    reload(tabId: string, signal: AbortSignal): void;
    open(tabId: string, ref: { section: string; id: string } | null, signal: AbortSignal): void;
    review(tabId: string, ids: string[] | undefined, action: 'promote' | 'discard', signal: AbortSignal): void;
  };
  calls: { url: string; init: RequestInit | undefined }[];
}

/** Slice the fetch layer plus `wikiFace` out of the bundle and wire a fake fetch. */
function loadFace(responses: { status?: number; body: unknown }[]): Harness {
  const start = bundle.indexOf('async function failureCode');
  const end = bundle.indexOf('/* ------------------------------------------------------------ store */');
  if (start < 0 || end < 0 || end < start) throw new Error('fetch/face section not found in client/wiki-client.js');
  const calls: Harness['calls'] = [];
  const queue = [...responses];
  const fakeFetch = async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = queue.shift() ?? { status: 200, body: {} };
    const status = next.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => next.body,
    };
  };
  const factory = new Function('fetch', `${bundle.slice(start, end)}\nreturn { wikiFace };`) as (
    fetchImpl: unknown,
  ) => { wikiFace: () => Harness['face'] };
  // `wikiFace()` is the Slot's `inject` factory; calling it with the session and
  // the action table is what the slot does, and what hands back the bound actions.
  return { face: factory(fakeFetch).wikiFace(), calls };
}

/** Record every action the face dispatches. */
function recordActions(): { actions: Record<string, FakeAction>; seen: [string, ...unknown[]][] } {
  const seen: [string, ...unknown[]][] = [];
  const names = ['start', 'treeLoading', 'treeLoaded', 'treeFailed', 'toggled', 'opened', 'pageLoaded', 'pageFailed', 'forget', 'reviewStarted', 'reviewed', 'reviewFailed'];
  const actions: Record<string, FakeAction> = {};
  for (const name of names) actions[name] = (...args: [string, ...unknown[]]) => void seen.push([name, ...args]);
  return { actions, seen };
}

const signal = (): AbortSignal => new AbortController().signal;

describe('wiki browser review request', () => {
  it('posts the picked ids as JSON, then refetches the tree so the new pages show up', async () => {
    const { face, calls } = loadFace([
      { body: { ok: true, action: 'promote', applied: 2, rejected: 0, discarded: 0, unknown_ids: [], pending_total: 1, results: [] } },
      { body: { root: '/w', sections: [], staging: [], failures: [], graph: { pages: 0, edges: 0, dangling: 0, orphans: 0 } } },
    ]);
    const { actions, seen } = recordActions();
    const bound = face('session', actions);

    bound.review('tab', ['pg-1', 'src-2'], 'promote', signal());
    // Two round trips, in order: the write, then the reload.
    await vi.waitFor(() => expect(calls).toHaveLength(2));

    expect(calls[0]!.url).toBe('/wiki/review');
    expect(calls[0]!.init?.method).toBe('POST');
    expect((calls[0]!.init?.headers as Record<string, string>)['content-type']).toBe('application/json');
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ action: 'promote', ids: ['pg-1', 'src-2'] });
    expect(calls[1]!.url).toBe('/wiki/tree');

    const order = seen.map((entry) => entry[0]);
    expect(order).toEqual(['reviewStarted', 'reviewed', 'treeLoading', 'treeLoaded']);
    const outcome = seen.find((entry) => entry[0] === 'reviewed')![2] as { applied: number; pending_total: number };
    expect(outcome).toMatchObject({ applied: 2, pending_total: 1 });
  });

  it('omits ids entirely when the user asked to promote everything', async () => {
    const { face, calls } = loadFace([{ body: { ok: true, applied: 1 } }, { body: { sections: [], staging: [], failures: [] } }]);
    const { actions } = recordActions();
    face('session', actions).review('tab', undefined, 'promote', signal());
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ action: 'promote' });
  });

  it('surfaces the server error code instead of refetching', async () => {
    const { face, calls } = loadFace([{ status: 415, body: { ok: false, error: 'wiki-http/unsupported-media' } }]);
    const { actions, seen } = recordActions();
    face('session', actions).review('tab', ['pg-1'], 'promote', signal());
    await vi.waitFor(() => expect(seen.some((entry) => entry[0] === 'reviewFailed')).toBe(true));
    expect(seen.find((entry) => entry[0] === 'reviewFailed')![2]).toBe('wiki-http/unsupported-media');
    // A failed write must not silently refresh the list as if it had worked.
    expect(seen.map((entry) => entry[0])).toEqual(['reviewStarted', 'reviewFailed']);
    expect(calls).toHaveLength(1);
  });
});
