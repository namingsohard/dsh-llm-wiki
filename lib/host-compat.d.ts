/**
 * The host-compatibility breadcrumb.
 *
 * `engines.dsh` (a single lower bound, see `test/compat.test.ts`) decides whether
 * the harness loads this bundle at all, and it deliberately has no upper bound: a
 * newer harness loads the plugin on the strength of one comparison. That is the
 * whole point of the range and also its blind spot — when a host that moves a seam
 * finally shows up, the plugin does not know it is the first one running there.
 *
 * This module closes that gap with a log line and nothing else. It answers one
 * question, "which harness am I running inside?", and when the answer is a release
 * other than the last one this plugin was composed against, it says so once at
 * activation. A maintainer who greps the host log then has a pointer to the audit
 * that decides whether anything this plugin reads actually moved.
 *
 * Every step degrades to `undefined` and an unknown host means "say nothing, assume
 * compatible". A probe misfire must never blank a working deployment, and nothing
 * here may throw: this runs on the activation path.
 *
 * @module
 */
/**
 * The harness release this plugin was last composed against, kept in step with
 * `engines.dsh`.
 *
 * Pinned to the **floor** of the range, not to the newest host audited: the notice
 * exists to say "you are on a release nobody vouched for", and every host at or
 * above the floor is vouched for by the range alone. So auditing 0.2.2-rc.5 (see
 * `MEASURED_HOSTS`) does not move this constant — only raising the floor does, and
 * `test/compat.test.ts` asserts the two agree.
 */
export declare const COMPOSED_AGAINST_HOST = "0.2.1-rc.2";
/** Just enough of a Cordis context to ask for a service; tests pass a stub. */
export interface HostProbeContext {
    get?(name: string, strict?: boolean): unknown;
}
/**
 * The running harness version, or `undefined` when it cannot be established.
 *
 * Two probes, both read-only: the host's `pluginPackages` service (a directory
 * lookup that needs no package export, and the only route that works when the
 * runtime sits inside `app.asar`), then `import.meta.resolve` on a co-versioned
 * package followed by its manifest. Both must land outside this package, because a
 * dev checkout answers with its own pinned `@deepseek-ai/*` devDependency.
 */
export declare function hostRuntimeVersion(ctx?: HostProbeContext): string | undefined;
/**
 * The one-line notice for a host this plugin was not composed against, or
 * `undefined` when there is nothing to say: an unknown host says nothing (fail
 * open), and the composed release says nothing (the normal case).
 */
export declare function hostCompatNotice(version: string | undefined, composedAgainst?: string): string | undefined;
/** Log the notice, if there is one. Never throws, never blocks activation. */
export declare function announceHostCompat(ctx: HostProbeContext & {
    logger?: {
        info?(message: string, ...args: unknown[]): void;
        warn?(message: string, ...args: unknown[]): void;
    };
}): void;
//# sourceMappingURL=host-compat.d.ts.map