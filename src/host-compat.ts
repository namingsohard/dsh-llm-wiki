import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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
export const COMPOSED_AGAINST_HOST = '0.2.1-rc.2';

/**
 * Host releases carry their version in every runtime package: the whole
 * `@deepseek-ai/dsh-*` train is versioned together, so any one of them answers the
 * question. Order is by how much we trust the copy — app-boot first, because its
 * own `package.json` is what the host's compatibility gate reads.
 */
const PROBES = ['@deepseek-ai/dsh-app-boot', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-session'];

/** The slice of the `pluginPackages` service this module needs, if the host provides one. */
interface PluginPackages {
  packageOf?(specifier: string, parentURL?: string | URL): { version?: unknown } | undefined;
}

/** Just enough of a Cordis context to ask for a service; tests pass a stub. */
export interface HostProbeContext {
  get?(name: string, strict?: boolean): unknown;
}

/** This package's name, used to recognize its own root while walking up. */
const SELF_NAME = 'dsh-llm-wiki';

/**
 * This package's own root: a version found beneath it is a pinned devDependency or a
 * sibling in the same checkout, never the harness. Walked up from this module so it
 * reads the same in `src/`, in `lib/`, and inside an installed copy.
 */
function ownRoot(): URL {
  let dir = new URL('.', import.meta.url);
  for (let depth = 0; depth < 6; depth += 1) {
    try {
      const manifest: unknown = JSON.parse(readFileSync(fileURLToPath(new URL('package.json', dir)), 'utf8'));
      if (typeof manifest === 'object' && manifest !== null && (manifest as { name?: unknown }).name === SELF_NAME) return dir;
    } catch {
      // No readable manifest at this level; keep going up.
    }
    const parent = new URL('../', dir);
    if (parent.href === dir.href) break;
    dir = parent;
  }
  return new URL('../', import.meta.url);
}

/** Read `version` out of a package manifest, rejecting anything under our own tree. */
function versionOfManifest(url: URL, root: URL): string | undefined {
  if (url.protocol !== 'file:') return undefined;
  if (url.href.startsWith(root.href)) return undefined;
  try {
    const manifest: unknown = JSON.parse(readFileSync(fileURLToPath(url), 'utf8'));
    const version = typeof manifest === 'object' && manifest !== null ? (manifest as { version?: unknown }).version : undefined;
    return typeof version === 'string' && version !== '' ? version : undefined;
  } catch {
    // Reading a real directory fails inside the packaged app unless the host's own
    // runtime is on the other side of an asar bridge — then this is the normal path.
    return undefined;
  }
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
export function hostRuntimeVersion(ctx?: HostProbeContext): string | undefined {
  const root = ownRoot();
  try {
    const packages = ctx?.get?.('pluginPackages', false) as PluginPackages | undefined;
    const version = packages?.packageOf?.('@deepseek-ai/dsh-app-boot', import.meta.url)?.version;
    if (typeof version === 'string' && version !== '') return version;
  } catch {
    // No such service on this host, or it refused the lookup. Fall through.
  }
  for (const specifier of PROBES) {
    for (const url of candidates(specifier)) {
      const version = versionOfManifest(url, root);
      if (version !== undefined) return version;
    }
  }
  return undefined;
}

/** Where a probe's manifest could live: the export map's answer, then the directories above the entry. */
function* candidates(specifier: string): Generator<URL> {
  let resolved: URL | undefined;
  try {
    resolved = new URL(import.meta.resolve(`${specifier}/package.json`));
  } catch {
    // The exports map does not expose package.json, or the package is not resolvable here.
    resolved = undefined;
  }
  if (resolved !== undefined) yield resolved;
  let dir: URL;
  try {
    // A package whose entry is `lib/index.js` needs to be walked up to its root.
    dir = new URL('.', resolved ?? new URL(import.meta.resolve(specifier)));
  } catch {
    return;
  }
  for (let depth = 0; depth < 5; depth += 1) {
    const manifest = new URL('package.json', dir);
    if (manifest.href !== resolved?.href) yield manifest;
    const parent = new URL('../', dir);
    if (parent.href === dir.href) break;
    dir = parent;
  }
}

/**
 * The one-line notice for a host this plugin was not composed against, or
 * `undefined` when there is nothing to say: an unknown host says nothing (fail
 * open), and the composed release says nothing (the normal case).
 */
export function hostCompatNotice(version: string | undefined, composedAgainst = COMPOSED_AGAINST_HOST): string | undefined {
  if (version === undefined || version === composedAgainst) return undefined;
  return `dsh-llm-wiki: running on harness ${version}, not ${composedAgainst}, the last release this plugin was composed against. `
    + `It loads because engines.dsh carries no upper bound; if the wiki misbehaves here, run \`pnpm compat ${version}\` and read its findings before assuming a wiki bug.`;
}

/** Log the notice, if there is one. Never throws, never blocks activation. */
export function announceHostCompat(ctx: HostProbeContext & { logger?: { info?(message: string, ...args: unknown[]): void; warn?(message: string, ...args: unknown[]): void } }): void {
  try {
    const notice = hostCompatNotice(hostRuntimeVersion(ctx));
    if (notice === undefined) return;
    if (typeof ctx.logger?.info === 'function') ctx.logger.info(notice);
    else ctx.logger?.warn?.(notice);
  } catch (error) {
    // A breadcrumb is never worth an activation failure.
    ctx.logger?.warn?.('dsh-llm-wiki: host compatibility probe failed: %s', error instanceof Error ? error.message : String(error));
  }
}
