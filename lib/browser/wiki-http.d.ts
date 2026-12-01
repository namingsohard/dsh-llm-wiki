import type { Context } from '@deepseek-ai/cordis';
import type { WikiConfig } from '../config.js';
import type { StagingQueue } from '../storage/staging.js';
import type { WikiStore } from '../storage/markdown-store.js';
/**
 * Read-only HTTP surface for the wiki browser client plugin
 * (`client/wiki-client.js`), plus one write route for the human's own review.
 *
 *   GET  /wiki/tree           the whole wiki as one small JSON document
 *   GET  /wiki/page?kind=&id= one page: parsed frontmatter + Markdown body
 *   GET  /wiki/staged?id=     one staged proposal (write-gate queue item)
 *   POST /wiki/review         apply or drop staged proposals the user picked
 *
 * The wiki root lives outside every session workspace, so the built-in
 * `workspaceFiles` Remote cannot list it; this module is the listing channel.
 *
 * `POST /wiki/review` is the one write here, and it is deliberate: with
 * `wiki.approval: "staging"` the queue only ever moves when a person answers, and
 * a session that disables approval prompts (full access) auto-rejects every
 * request — so the pane has to be able to act as the answerer itself. The route
 * does not reimplement promotion: it calls the same `WikiToolsHandle.review` the
 * `wiki_review` tool runs after its approval step, so pages, edges, backlinks and
 * the journal come out identical.
 *
 * Security mirrors open-in-app: every handler asks the composition's `connection`
 * service for a rejection first (Host/Origin fence + browser login token; 0.2.3+
 * hands the route an admitted Peer instead), and ids are re-validated against the
 * page-slug grammar before anything touches the filesystem, so no request path can
 * escape the root. The write route additionally requires
 * `content-type: application/json` — a cross-origin HTML form cannot send that
 * header, and a scripted cross-origin fetch would need a preflight this server
 * never grants.
 *
 * Both `webServer` and `connection` are optional: this plugin also runs in
 * headless/test hosts, where the routes simply do not exist (one warning).
 *
 * @module dsh-llm-wiki/browser/wiki-http
 */
/** Route paths, also what the client bundle fetches (same-origin). */
export declare const WIKI_TREE_ROUTE = "/wiki/tree";
export declare const WIKI_PAGE_ROUTE = "/wiki/page";
export declare const WIKI_STAGED_ROUTE = "/wiki/staged";
export declare const WIKI_REVIEW_ROUTE = "/wiki/review";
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
    headers?: Record<string, string | string[] | undefined>;
    /** Tests hand the parsed body; a real request is read from its stream. */
    body?: unknown;
}
/** Handlers for the four routes, extracted so tests can drive them directly. */
export interface WikiHttpHandlers {
    tree(req: WikiHttpRequest, res: WikiHttpResponse): Promise<void>;
    page(req: WikiHttpRequest, res: WikiHttpResponse): Promise<void>;
    staged(req: WikiHttpRequest, res: WikiHttpResponse): Promise<void>;
    review(req: WikiHttpRequest, res: WikiHttpResponse): Promise<void>;
}
/** The one write path this module needs: the tools' own review, unchanged. */
export interface ReviewController {
    review(ids: string[] | undefined, action: 'promote' | 'discard'): Promise<{
        applied: number;
        rejected: number;
        discarded: number;
        unknown_ids: string[];
        pending_total: number;
        results: {
            id: string;
            status: string;
            detail: string;
        }[];
    }>;
}
/**
 * Build the read-only handlers over one store, plus the review route when the
 * plugin entry supplies the tools' write path. A missing root answers an
 * empty tree rather than an error — an agent that never wrote is a valid
 * state, and the first `ensureInit` race (startup mkdir) must not 500.
 */
export declare function createWikiHttpHandlers(store: WikiStore, staging: StagingQueue, config: WikiConfig, controller?: ReviewController): WikiHttpHandlers;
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
export declare function registerWikiHttp(ctx: Context, store: WikiStore, staging: StagingQueue, config: WikiConfig, controller?: ReviewController): void;
//# sourceMappingURL=wiki-http.d.ts.map