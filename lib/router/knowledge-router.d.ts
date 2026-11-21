import type { Coverage, MatchStats, RouterDecision, SearchHit } from '../types.js';
/** True when a query asks for something time-sensitive (any language). */
export declare function isTimeSensitive(query: string): boolean;
/**
 * How many hits a verdict is actually worth shipping. `none` means the payload
 * contradicts itself: the advice says there is nothing here, and eight page
 * records say otherwise. Cap it, so "nothing" costs ~600 tokens instead of
 * ~1500. Every other bucket keeps the caller's limit (`config.searchLimit`).
 */
export declare const NONE_COVERAGE_LIMIT = 3;
/** Effective hit count for a verdict; the caller's limit is never raised. */
export declare function effectiveHitLimit(limit: number, coverage: Coverage): number;
/** Map raw top score (plus its coverage evidence) to a coverage bucket. */
export declare function coverageFromScore(topScore: number | undefined, match?: MatchStats): Coverage;
/**
 * The coverage reading of a hit list, without any advice text. This is the one
 * place the bucket thresholds are applied, so `searchWiki` (which needs the
 * verdict before it decides how many hits to ship) and {@link routeQuery} can
 * never disagree about what the same hits mean.
 */
export declare function coverageVerdict(hits: readonly SearchHit[], query: string): Coverage;
/**
 * Re-label a decision with a coverage bucket the retrieval layer cannot know
 * about — `staged` (a matching proposal is parked in `staging/`, invisible to
 * search) or `evidence` (a matching source is recorded in the acquisition
 * journal but was never written up). Tools call this instead of hand-editing
 * verdict fields, so the invariants below stay in one place.
 *
 * The rules, in order:
 * 1. `coverage` is always the one passed in; a `patch.coverage` is ignored.
 * 2. `useWiki` / `needWeb` are re-derived from the bucket table unless the
 *    patch states them explicitly (a caller that knows better may say so).
 * 3. `advice` / `nextStep` / `guideTopic` are regenerated for the new bucket
 *    when the bucket actually changed — the old prose describes the old verdict,
 *    and "Wiki covers this well" attached to `staged` would be a lie. A changed
 *    bucket is not re-checked for time sensitivity (the caller passes the bucket
 *    it decided on). Same bucket, or any patch field, wins over the default.
 * 4. Everything else (including `topHit`) is carried over unless patched.
 */
export declare function withCoverage(decision: RouterDecision, coverage: Coverage, patch?: Partial<RouterDecision>): RouterDecision;
/**
 * Decide how to answer a query given retrieval results.
 * @param hits - ranked hits from {@link grep-retriever} (may be empty).
 * @param query - the original query (used for time-sensitivity detection).
 */
export declare function routeQuery(hits: readonly SearchHit[], query: string): RouterDecision;
//# sourceMappingURL=knowledge-router.d.ts.map