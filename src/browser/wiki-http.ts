import type { Context } from '@deepseek-ai/cordis';
import type { WikiConfig } from '../config.js';
import { isValidPageId } from '../storage/id-slug.js';
import type { StagingQueue, StagedEntry } from '../storage/staging.js';
import type { WikiStore } from '../storage/markdown-store.js';
import type { PageKind, WikiPage } from '../types.js';
import { WikiGraph, graphView, type GraphEdge } from '../graph/graph.js';
import { graphOptionsOf } from '../validator/checks.js';
import { suggestNeighbors } from '../graph/suggest.js';

/**
 * Read-only HTTP surface for the wiki browser client plugin
 * (`client/wiki-client.js`). Two GET routes on the composition's `webServer`,
 * shaped after `@deepseek-ai/dsh-host-open-in-app`:
 *
 *   GET /wiki/tree           the whole wiki as one small JSON document
 *   GET /wiki/page?kind=&id= one page: parsed frontmatter + Markdown body
 *   GET /wiki/staged?id=     one staged proposal (write-gate queue item)
 *
 * The wiki root lives outside every session workspace, so the built-in
 * `workspaceFiles` Remote cannot list it; this module is the listing channel.
 * It never writes: promotion stays with `wiki_review` in the agent flow.
 *
 * Security mirrors open-in-app: every handler asks the composition's
 * `connection` service for a rejection first (Host/Origin fence + browser
 * login token), and ids are re-validated against the page-slug grammar before
 * anything touches the filesystem, so no request path can escape the root.
 *
 * Both `webServer` and `connection` are optional: this plugin also runs in
 * headless/test hosts, where the routes simply do not exist (one warning).
 *
 * @module dsh-llm-wiki/browser/wiki-http
 */

/** Route paths, also what the client bundle fetches (same-origin). */
export const WIKI_TREE_ROUTE = '/wiki/tree';
export const WIKI_PAGE_ROUTE = '/wiki/page';
export const WIKI_STAGED_ROUTE = '/wiki/staged';

/** The page kinds a request may name, in the order the tree lists them. */
const KINDS: readonly PageKind[] = ['concept', 'entity', 'source'];

/** JSON response (no-store: the wiki changes under the agent's hands). */
function sendJson(res: WikiHttpResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(payload));
}

/** The minimal response surface the handlers touch (node's ServerResponse fits). */
export interface WikiHttpResponse {
  statusCode: number;
  /** Node exposes it; the fake in tests may leave it undefined. */
  writableEnded?: boolean;
  setHeader(name: string, value: string): void;
  end(chunk?: string): void;
}

/** The minimal request surface the handlers touch (node's IncomingMessage fits). */
export interface WikiHttpRequest {
  method?: string;
  url?: string;
}

/** One page row in the tree: enough to draw a list, never the body. */
interface TreePageRow {
  id: string;
  title: string;
  status: string;
  updated: string;
  tags: string[];
  /** Declared + derived knowledge edges leaving this page. */
  links: number;
  /** Edges arriving at this page. 0 means it is unreachable from the rest. */
  backlinks: number;
  /** Edges leaving toward a page that does not exist. */
  dangling: number;
}

/** One staging row in the tree: pitch line only; the payload needs /wiki/staged. */
interface TreeStagingRow {
  id: string;
  type: string;
  kind: string;
  staged_at: string;
  pitch: string;
}

/** Trim a pitch to one list line without cutting mid-multibyte-run visually. */
function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 160 ? `${flat.slice(0, 157)}...` : flat;
}

/** Sort rows by title, then id; CJK titles sort by locale default. */
function byTitle(a: TreePageRow, b: TreePageRow): number {
  return a.title.localeCompare(b.title) || a.id.localeCompare(b.id);
}

/** Handlers for the three routes, extracted so tests can drive them directly. */
export interface WikiHttpHandlers {
  tree(req: WikiHttpRequest, res: WikiHttpResponse): Promise<void>;
  page(req: WikiHttpRequest, res: WikiHttpResponse): Promise<void>;
  staged(req: WikiHttpRequest, res: WikiHttpResponse): Promise<void>;
}

/**
 * Build the read-only handlers over one store. A missing root answers an
 * empty tree rather than an error — an agent that never wrote is a valid
 * state, and the first `ensureInit` race (startup mkdir) must not 500.
 */
export function createWikiHttpHandlers(store: WikiStore, staging: StagingQueue, config: WikiConfig): WikiHttpHandlers {
  const methodGuard = (req: WikiHttpRequest, res: WikiHttpResponse): boolean => {
    if (req.method === 'GET' || req.method === 'HEAD') return true;
    res.statusCode = 405;
    res.setHeader('allow', 'GET');
    res.end();
    return false;
  };

  const queryOf = (req: WikiHttpRequest): URL | undefined => {
    try {
      return new URL(String(req.url ?? ''), 'http://wiki.local');
    } catch {
      return undefined;
    }
  };

  const tree = async (req: WikiHttpRequest, res: WikiHttpResponse): Promise<void> => {
    if (!methodGuard(req, res)) return;
    const [{ pages, failures }, staged] = await Promise.all([store.listPages(KINDS), staging.list()]);
    const graph = WikiGraph.fromPages(pages, graphOptionsOf(config));
    const sections = KINDS.map((kind) => ({
      kind,
      pages: pages
        .filter((page) => page.kind === kind)
        .map((page): TreePageRow => ({
          id: page.id,
          title: page.title,
          status: page.status,
          updated: page.updated,
          tags: page.tags,
          links: graph.knowledgeOutbound(page.id),
          backlinks: graph.knowledgeInbound(page.id),
          dangling: graph.danglingOf(page.id).length,
        }))
        .sort(byTitle),
    }));
    const stagingRows: TreeStagingRow[] = staged.entries.map((entry) => ({
      id: entry.id,
      type: entry.type,
      kind: entry.kind,
      staged_at: entry.staged_at,
      pitch: oneLine(entry.pitch),
    }));
    sendJson(res, 200, {
      ok: true,
      root: store.root,
      version: store.version,
      approval: config.approval,
      sections,
      staging: stagingRows,
      // The graph's shape, so the list can say "this wiki is 3 edges" without
      // a second round trip. Derived, never stored.
      graph: graphView(graph),
      // Pages on disk that failed to parse: shown verbatim so the browser
      // stops looking like it "lost" files the linter can still see.
      failures: failures.map((failure) => ({ path: failure.path, message: failure.message })),
    });
  };

  const page = async (req: WikiHttpRequest, res: WikiHttpResponse): Promise<void> => {
    if (!methodGuard(req, res)) return;
    const query = queryOf(req);
    const kind = query?.searchParams.get('kind') ?? '';
    const id = query?.searchParams.get('id') ?? '';
    if (!query || !KINDS.includes(kind as PageKind) || !isValidPageId(id)) {
      sendJson(res, 400, { ok: false, error: 'wiki-http/invalid-request' });
      return;
    }
    const loaded = await store.read(id);
    // `read` searches every kind; the requested directory must actually hold it.
    if (loaded === undefined || loaded.kind !== kind) {
      sendJson(res, 404, { ok: false, error: 'wiki-http/not-found' });
      return;
    }
    // The reader shows where this page sits in the graph, which is a question
    // about the whole corpus; pages here are hand-curated knowledge, so the
    // listing is proportionate (and the tree route does the same on every open).
    const { pages } = await store.listPages(KINDS);
    const graph = WikiGraph.fromPages(pages, graphOptionsOf(config));
    sendJson(res, 200, { ok: true, ...pagePayload(loaded, config, graph) });
  };

  const staged = async (req: WikiHttpRequest, res: WikiHttpResponse): Promise<void> => {
    if (!methodGuard(req, res)) return;
    const query = queryOf(req);
    const id = query?.searchParams.get('id') ?? '';
    if (!query || !isValidPageId(id)) {
      sendJson(res, 400, { ok: false, error: 'wiki-http/invalid-request' });
      return;
    }
    const entry = await staging.read(id);
    if (entry === undefined) {
      sendJson(res, 404, { ok: false, error: 'wiki-http/not-found' });
      return;
    }
    sendJson(res, 200, { ok: true, staged: stagedPayload(entry) });
  };

  return { tree, page, staged };
}

/** One graph edge in wire shape (the reader draws it, never recomputes it). */
interface EdgeRow {
  id: string;
  title: string;
  kind: string;
  via: string;
  relation?: string;
}

/** Strip a page to wire fields, truncating a body past the inspect cap. */
function pagePayload(page: WikiPage, config: WikiConfig, graph: WikiGraph): Record<string, unknown> {
  const cap = config.maxInspectBytes;
  const body = Buffer.byteLength(page.body, 'utf8') > cap ? `${page.body.slice(0, cap)}\n\n…` : page.body;
  const edgeKinds: GraphEdge['kind'][] = graph.options.wikiLinkEdges ? ['link', 'wikilink'] : ['link'];

  const backlinks: EdgeRow[] = [];
  for (const edge of graph.incoming(page.id, edgeKinds)) {
    const from = graph.get(edge.from);
    if (from === undefined || from.id === page.id) continue;
    if (backlinks.some((row) => row.id === from.id && row.via === edge.kind && (row.relation ?? '') === (edge.relation ?? ''))) continue;
    const row: EdgeRow = { id: from.id, title: from.title, kind: from.kind, via: edge.kind };
    if (edge.relation !== undefined) row.relation = edge.relation;
    backlinks.push(row);
  }
  backlinks.sort((a, b) => a.id.localeCompare(b.id));

  const outgoing = page.links.map((link) => {
    const target = graph.get(link.target);
    const row: { target: string; title: string; exists: boolean; relation?: string } = {
      target: link.target,
      title: target?.title ?? link.target,
      exists: target !== undefined,
    };
    if (link.relation !== undefined) row.relation = link.relation;
    return row;
  });

  const dangling = graph.danglingOf(page.id).map((edge) => {
    const row: { target: string; via: string; relation?: string } = { target: edge.target, via: edge.kind };
    if (edge.relation !== undefined) row.relation = edge.relation;
    return row;
  });

  // Nominations, not facts: the reader shows them apart, and the only way to
  // make one real is a write the agent or the user decided on.
  const candidates =
    config.linkSuggest && page.kind !== 'source'
      ? suggestNeighbors(graph, { id: page.id, title: page.title, tags: page.tags, body: page.body }, {
          limit: config.linkSuggestLimit,
          minScore: config.linkSuggestMinScore,
          agingAfterDays: config.agingAfterDays,
          staleAfterDays: config.staleAfterDays,
        })
      : [];

  return {
    page: {
      id: page.id,
      kind: page.kind,
      title: page.title,
      status: page.status,
      revision: page.revision,
      created: page.created,
      updated: page.updated,
      tags: page.tags,
      links: page.links,
      sources: page.sources,
      ...(page.url === undefined ? {} : { url: page.url }),
      ...(page.obtained === undefined ? {} : { obtained: page.obtained }),
      ...(page.supersededBy === undefined ? {} : { supersededBy: page.supersededBy }),
      body,
      truncated: body !== page.body,
      graph: {
        outgoing,
        backlinks,
        dangling,
        candidates,
        referenced_by: page.kind === 'source' ? graph.referencedBy(page.id) : [],
        stats: graphView(graph),
      },
    },
  };
}

/** Cap a staged payload the same way; the JSON viewer never needs more. */
function stagedPayload(entry: StagedEntry): Record<string, unknown> {
  return { ...entry };
}

/**
 * The subset of the composition's `connection` service the fence calls.
 *
 * `requestRejection` is optional because DSH 0.2.3 removed it: route admission
 * moved into `webServer` itself (`WebRoute.auth` plus `connection.admit()`), and
 * the admitted Peer arrives as the handler's third argument. Both shapes are
 * supported because `engines.dsh` carries no upper bound — a host either proves
 * admission by handing us a peer or by answering the request-time fence.
 */
interface ConnectionFence {
  requestRejection?(req: WikiHttpRequest): number | undefined;
}

/**
 * The subset of the composition's `webServer` service routes register on.
 *
 * The trailing `peer` is 0.2.3's admitted Peer (`WebRoute.handler` gained it);
 * 0.2.1/0.2.2 call the same handler with two arguments, which is why the
 * parameter is optional here.
 */
interface WebServerSeat {
  register(route: { kind: 'exact'; path: string; handler: (req: WikiHttpRequest, res: WikiHttpResponse, peer?: unknown) => Promise<void> | void }): () => void;
}

/** Mount-order patience: which service arrives before this plugin is a per-boot race. */
const REGISTER_RETRY_MS = 500;
const REGISTER_WAIT_MS = 45_000;

/**
 * Register the three routes once this host carries a web surface. Optional on
 * purpose: `inject` stays host-agnostic (`tools`, `systemPrompt`), and a
 * headless host simply never shows a `webServer` — the wait lapses in silence.
 *
 * Neither service is captured once at apply time, because mount order is a
 * per-boot race (one boot served live 404s after `connection` turned out to
 * mount after this fiber). `webServer` is therefore awaited through bounded
 * retries, and admission is decided per request: a host that hands the route an
 * admitted Peer (0.2.3+) needs nothing more, one that exposes the request-time
 * fence (0.2.1/0.2.2) is asked through it, and a host offering neither fails
 * closed with 503 — no host restart, the pane's reload is enough.
 */
export function registerWikiHttp(ctx: Context, store: WikiStore, staging: StagingQueue, config: WikiConfig): void {
  const handlers = createWikiHttpHandlers(store, staging, config);
  // A partial context (test harnesses call apply() against stubs without the
  // lifecycle surface) gets one attempt and no timer — nothing could own it.
  const managed = typeof ctx.effect === 'function';
  const body = () => {
    let lapseTimer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let disposers: (() => void)[] | undefined;

    const fence = (): ConnectionFence | undefined => ctx.get('connection', false) as ConnectionFence | undefined;

    /**
     * Answer the request here and return `true`, or leave it to the handler.
     *
     * Fail closed, but never throw: DSH answers a route handler that throws with
     * a bare `400` and no body (`dsh-host-webserver` — `writeHead(400)` in the
     * dispatch catch), which a pane can only report as `http/400`. So every way
     * of not proving admission ends in a status this module writes itself.
     */
    const guard = (req: WikiHttpRequest, res: WikiHttpResponse, peer?: unknown): boolean => {
      // 0.2.3+: the host matched the route, applied its own auth policy to the
      // request and handed the admitted Peer to this handler. That peer *is* the
      // proof of admission, so the request-time fence would be a second opinion
      // about a decision the host already made — and on 0.2.3 it does not exist.
      if (peer !== undefined) return false;
      const connection = fence();
      const reject = connection?.requestRejection;
      if (connection === undefined) {
        // Fail closed: a web surface without the trust fence answers nothing.
        res.statusCode = 503;
        res.end();
        return true;
      }
      if (typeof reject !== 'function') {
        // No peer and no request-time fence: this host proves admission some third
        // way, and serving an unproven request would be worse than not serving.
        res.statusCode = 503;
        res.end();
        return true;
      }
      let rejection: number | undefined;
      try {
        rejection = reject.call(connection, req);
      } catch (error) {
        ctx.logger?.warn?.('dsh-llm-wiki: trust fence threw for %s: %s', req.url, error instanceof Error ? error.message : String(error));
        res.statusCode = 503;
        res.end();
        return true;
      }
      if (rejection === undefined) return false;
      res.statusCode = rejection;
      res.end();
      return true;
    };

    /** How this host proves admission, for the one line the boot log carries. */
    const admissionMode = (): string => {
      const connection = fence();
      if (connection === undefined) return 'pending';
      return typeof connection.requestRejection === 'function' ? 'request fence' : 'host route auth';
    };

    const tryRegister = (): (() => void)[] | undefined => {
      const webServer = ctx.get('webServer', false) as WebServerSeat | undefined;
      if (webServer === undefined) return undefined;
      const registered: (() => void)[] = [];
      const route = (path: string, handler: (req: WikiHttpRequest, res: WikiHttpResponse) => Promise<void>) => {
        registered.push(
          webServer.register({
            kind: 'exact',
            path,
            handler: async (req, res, peer?: unknown) => {
              if (guard(req, res, peer)) return;
              await handler(req, res).catch((error: unknown) => {
                // A settled header means the only honest answer is to drop the socket body.
                if (res.statusCode >= 200 && res.writableEnded !== true) sendJson(res, 500, { ok: false, error: 'wiki-http/internal' });
                ctx.logger?.warn?.('dsh-llm-wiki: wiki browser route %s failed: %s', path, error instanceof Error ? error.message : String(error));
              });
            },
          }),
        );
      };
      route(WIKI_TREE_ROUTE, handlers.tree);
      route(WIKI_PAGE_ROUTE, handlers.page);
      route(WIKI_STAGED_ROUTE, handlers.staged);
      ctx.logger?.info?.('dsh-llm-wiki: wiki browser routes active at %s (root %s, admission %s)', WIKI_TREE_ROUTE, store.root, admissionMode());
      return registered;
    };

    disposers = tryRegister();
    if (disposers === undefined && managed) {
      const deadline = Date.now() + REGISTER_WAIT_MS;
      const tick = () => {
        if (stopped) return;
        disposers = tryRegister();
        if (disposers !== undefined) return;
        if (Date.now() < deadline) lapseTimer = setTimeout(tick, REGISTER_RETRY_MS);
        else ctx.logger?.debug?.('dsh-llm-wiki: no web surface within %dms — wiki browser routes stay off', REGISTER_WAIT_MS);
      };
      lapseTimer = setTimeout(tick, REGISTER_RETRY_MS);
    }

    return () => {
      stopped = true;
      if (lapseTimer !== undefined) clearTimeout(lapseTimer);
      for (const dispose of disposers ?? []) dispose();
    };
  };
  if (managed) ctx.effect(body, 'dsh-llm-wiki: wiki browser routes');
  else body();
}
