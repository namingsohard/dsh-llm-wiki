/**
 * Knowledge Router: the decision layer that coordinates Wiki Retrieval with
 * external acquisition (DSH Web Search). It scores how well the wiki covers a
 * query and advises wiki-first reuse versus a web round-trip. The router is
 * deterministic and advisory; the agent remains the final authority, per the
 * blueprint's "Wiki 覆盖程度 / 知识新鲜度 / 当前任务需求" criteria.
 *
 * @module dsh-llm-wiki/router/knowledge-router
 */
/**
 * Terms that make a query time-sensitive — a stale wiki is not enough.
 *
 * ASCII and CJK are matched separately on purpose. JS `\b` treats only
 * `[A-Za-z0-9_]` as word characters, so a Han character is a non-boundary on
 * both sides: `\b最新\b` can never match inside natural Chinese (only when the
 * term is flanked by ASCII alphanumerics). CJK terms therefore go unanchored.
 */
const TIME_SENSITIVE_ASCII = /\b(20\d{2}|latest|current|recent|recently|today|yesterday|now|this\s+(?:week|month|year))\b/i;
const TIME_SENSITIVE_CJK = /最新|最近|当前|今年|本月|本周|昨天|今天/;
/** True when a query asks for something time-sensitive (any language). */
export function isTimeSensitive(query) {
    return TIME_SENSITIVE_ASCII.test(query) || TIME_SENSITIVE_CJK.test(query);
}
/**
 * Coverage buckets, from the raw score and — since a loud match on one
 * incidental term is not coverage — from how much of the query the page
 * actually answered. A page about Earth used to read as "partial" coverage for
 * a question about maps: one shared word in the title scored 4, which was the
 * whole bar. The ratio and `strong` floors below are what keep that in `low`.
 */
const HIGH_MIN_SCORE = 8;
const PARTIAL_MIN_SCORE = 3;
/** Anything below this is not a hit worth a bucket. */
const ANY_MIN_SCORE = 1;
/** Fraction of the query's weighted terms the page must answer to be `high`. */
const HIGH_MIN_RATIO = 0.6;
/** Fraction that is enough to call it partial coverage rather than background. */
const PARTIAL_MIN_RATIO = 0.34;
/**
 * Specific query terms that must land in the page's identity fields (title,
 * tags/aliases, id) for `high` — the "No web search needed" verdict.
 *
 * Two, not one, because one is what a two-word generic query produces by
 * accident: `角色 设定` matched a page about graphics cvars exactly once
 * (`角色` in its title) and the router told the model the wiki covers it well.
 * Measured genuine hits carry 4.2–8.4 strong; the false highs carried 1.8, so
 * one identity term is the line between "shares a word" and "is the subject".
 * Below it the verdict falls to `partial`, which still says "read it if it is
 * yours" but no longer suppresses the web search.
 */
const HIGH_MIN_STRONG = 2;
/**
 * How many hits a verdict is actually worth shipping. `none` means the payload
 * contradicts itself: the advice says there is nothing here, and eight page
 * records say otherwise. Cap it, so "nothing" costs ~600 tokens instead of
 * ~1500. Every other bucket keeps the caller's limit (`config.searchLimit`).
 */
export const NONE_COVERAGE_LIMIT = 3;
/** Effective hit count for a verdict; the caller's limit is never raised. */
export function effectiveHitLimit(limit, coverage) {
    return coverage === 'none' ? Math.min(limit, NONE_COVERAGE_LIMIT) : limit;
}
/** Map raw top score (plus its coverage evidence) to a coverage bucket. */
export function coverageFromScore(topScore, match) {
    if (topScore === undefined || topScore < ANY_MIN_SCORE)
        return 'none';
    const byScore = topScore >= HIGH_MIN_SCORE ? 'high' : topScore >= PARTIAL_MIN_SCORE ? 'partial' : 'low';
    // Synthesised hits carry no match stats: fall back to the score alone.
    if (match === undefined || match.total <= 0)
        return byScore;
    const ratio = match.matched / match.total;
    if (byScore === 'high' && ratio >= HIGH_MIN_RATIO && match.strong >= HIGH_MIN_STRONG)
        return 'high';
    if (topScore >= PARTIAL_MIN_SCORE && ratio >= PARTIAL_MIN_RATIO)
        return 'partial';
    return 'low';
}
function downgrade(coverage) {
    switch (coverage) {
        case 'high':
            return 'partial';
        case 'partial':
        case 'low':
            return 'low';
        // Annotations (see {@link Coverage}) are not retrieval verdicts and are
        // never produced here; if one is handed in, it passes through untouched.
        case 'none':
        case 'staged':
        case 'evidence':
            return coverage;
    }
}
/** Compact, honest rendering of the match stats, for the model to judge with. */
function matchNote(match) {
    if (match === undefined || match.total <= 0)
        return '';
    const num = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
    const strong = match.strong >= 1
        ? `, ${num(match.strong)} of them in its title, tags or id`
        : ', none of them a specific term in its title, tags or id';
    return ` (matched ${num(match.matched)}/${num(match.total)} of your query terms${strong})`;
}
/**
 * The coverage reading of a hit list, without any advice text. This is the one
 * place the bucket thresholds are applied, so `searchWiki` (which needs the
 * verdict before it decides how many hits to ship) and {@link routeQuery} can
 * never disagree about what the same hits mean.
 */
export function coverageVerdict(hits, query) {
    const top = hits[0];
    let coverage = coverageFromScore(top?.score, top?.match);
    if (top !== undefined && top.freshness === 'stale')
        coverage = downgrade(coverage);
    if (isTimeSensitive(query) && coverage === 'high')
        coverage = 'partial';
    return coverage;
}
/** `useWiki` per bucket: is the wiki a primary source for the answer? */
const USE_WIKI = {
    high: true,
    partial: true,
    low: false,
    none: false,
    // Something exists, but it is not readable knowledge yet: a pending proposal
    // still in staging/, or a recorded source that was never written up.
    staged: false,
    evidence: false,
};
/** `needWeb` per bucket: is the wiki alone not enough? Only `high` is enough. */
const NEED_WEB = {
    high: false,
    partial: true,
    low: true,
    none: true,
    staged: true,
    evidence: true,
};
/**
 * The prose half of a verdict: what the model is told to do, for every bucket
 * including the two annotations. One function, so `routeQuery` and
 * {@link withCoverage} can never disagree about what a bucket means.
 */
function adviseFor(coverage, top, timeSensitive) {
    const id = top?.id ?? '';
    switch (coverage) {
        case 'high':
            return {
                advice: `Wiki covers this well (top hit "${id}", score ${top?.score ?? 0}). Reuse it: wiki_inspect the page and cite its sources. No web search needed.`,
                nextStep: `wiki_inspect({ id: "${id}" }) — answer from that page and cite its sources; skip the web.`,
                guideTopic: 'router',
            };
        case 'partial': {
            // Deliberately not an instruction to read the page: the router cannot tell
            // "same subject, thinner" from "shares a word". The agent can, so it gets
            // the evidence and both branches, not an order.
            const advice = `Top hit "${id}"${matchNote(top?.match)} may be your subject or merely share a word with it — you know the question, the score does not, so judge it from its title and snippet. Same subject: read it, fetch only what is missing, merge it back with wiki_mutate (UPDATE / LINK). Different subject: skip it, get the substance from the web, and CREATE its own page rather than folding it into "${id}".${timeSensitive ? ' The query looks time-sensitive — verify freshness against a current source.' : ''}`;
            return {
                advice,
                nextStep: timeSensitive
                    ? `Judge "${id}" against the question first: yours → wiki_inspect it, then web_search the current state and wiki_mutate op "update" on it; not yours → web_search and wiki_mutate op "create".`
                    : `Judge "${id}" against the question first: yours → wiki_inspect it, web_search only the gap, then wiki_mutate op "update" (or "link"); not yours → web_search and wiki_mutate op "create" a separate page.`,
                guideTopic: 'mutation',
            };
        }
        case 'low':
            return {
                advice: `Wiki has only weakly-related pages: top hit "${id}"${matchNote(top?.match)}. Treat them as background, not as an answer; run a web search for the substance, then persist it in one call with wiki_capture({subject, gist, url}) — it files the source card, the page and the provenance together. Reach for wiki_source_save + wiki_mutate only for a link-only card or when you want to set the admission scores yourself.`,
                nextStep: timeSensitive
                    ? 'web_search the current state, then wiki_capture({subject, gist, url}) — and re-verify before you rely on the weakly-related pages.'
                    : 'web_search for the substance, then wiki_capture({subject, gist, url}) — the gist carries the substance, the url is recorded as its provenance.',
                guideTopic: 'extraction',
            };
        case 'none':
            // `none` is the bucket where the payload used to contradict itself: the
            // advice said "no relevant knowledge" and the hits array shipped eight page
            // records. The wording now names the absence explicitly (and searchWiki
            // caps the hits at {@link NONE_COVERAGE_LIMIT}) so nothing here reads as
            // "something to go read".
            return {
                advice: 'Wiki has no relevant knowledge yet — no hits worth reading. Acquire via web search / document reading, then persist in one call: wiki_capture({subject, gist, url}) files the source card, the page and the provenance, and shows up in the next search as a pending proposal.',
                nextStep: 'web_search this query, then wiki_capture({subject, gist, url}) — one call instead of the old source-card-then-create pair.',
                guideTopic: 'extraction',
            };
        case 'staged':
            return {
                advice: 'The only matching knowledge is still a pending proposal: it lives in staging/, so it cannot be read yet and does not count as wiki coverage. Do not re-fetch the material — get the proposal approved (wiki_review action "promote") and search again.',
                nextStep: 'wiki_review({ action: "promote" }) to make the pending page live, then wiki_search the same query again before doing any web work.',
                guideTopic: 'mutation',
            };
        case 'evidence':
            return {
                advice: 'No live page covers this, but the acquisition journal records a matching source you already fetched — the evidence exists, the write-up does not. Write it up instead of fetching it a second time.',
                nextStep: 'wiki_capture({ subject: <the subject>, gist: <what that source actually says>, url: <the recorded url> }) to turn the recorded evidence into a page.',
                guideTopic: 'extraction',
            };
    }
}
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
export function withCoverage(decision, coverage, patch = {}) {
    const relabelled = coverage !== decision.coverage;
    const text = relabelled ? adviseFor(coverage, decision.topHit, false) : { advice: decision.advice, nextStep: decision.nextStep, guideTopic: decision.guideTopic };
    const merged = {
        ...decision,
        advice: patch.advice ?? text.advice,
        nextStep: patch.nextStep ?? text.nextStep,
        guideTopic: patch.guideTopic ?? text.guideTopic,
        coverage,
        useWiki: patch.useWiki ?? USE_WIKI[coverage],
        needWeb: patch.needWeb ?? NEED_WEB[coverage],
    };
    return merged;
}
/**
 * Decide how to answer a query given retrieval results.
 * @param hits - ranked hits from {@link grep-retriever} (may be empty).
 * @param query - the original query (used for time-sensitivity detection).
 */
export function routeQuery(hits, query) {
    const top = hits[0];
    const coverage = coverageVerdict(hits, query);
    const decision = {
        coverage,
        useWiki: USE_WIKI[coverage],
        needWeb: NEED_WEB[coverage],
        ...adviseFor(coverage, top, isTimeSensitive(query)),
    };
    if (top !== undefined)
        decision.topHit = top;
    return decision;
}
//# sourceMappingURL=knowledge-router.js.map