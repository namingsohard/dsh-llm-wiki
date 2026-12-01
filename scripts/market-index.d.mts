/**
 * Types for `scripts/market-index.mjs`, the generator of `market/index.json`.
 *
 * The generator is plain ESM run by Node, so it carries no build step; this declaration
 * exists so the test suite can import it under `moduleResolution: NodeNext` and so the
 * document it emits is described once, in the same terms the Host's format 1 uses.
 */

/** Where one exact version is installed from; this repository lists Git commits only. */
export interface MarketIndexSource {
  readonly type: 'git'
  /** Canonical https repository URL: no credentials, query, or fragment. */
  readonly url: string
  /** Lowercase 40-hex-digit commit SHA. */
  readonly commit: string
  /** Relative POSIX package directory; absent means the repository root. */
  readonly path?: string
}

/** Runtime requirements of one version. */
export interface MarketIndexEngines {
  /** SemVer range of DSH versions the version runs on. */
  readonly dsh?: string
}

/** One installable version of the plugin. */
export interface MarketIndexVersion {
  readonly version: string
  /** Commit time of the release commit, in Unix seconds. */
  readonly publishTimestamp: number
  readonly source: MarketIndexSource
  readonly engines: MarketIndexEngines
}

/** One localized text of the index. */
export type MarketLocalizedText = string | Readonly<Record<string, string>>

/** One installable bundle and its listed versions. */
export interface MarketIndexPlugin {
  readonly name: string
  readonly title?: MarketLocalizedText
  readonly description?: MarketLocalizedText
  readonly author?: string
  readonly homepage?: string
  readonly repository?: { readonly url: string; readonly directory?: string }
  readonly metadata?: {
    readonly category?: string
    readonly keywords?: readonly string[]
    readonly labels?: readonly string[]
    readonly sortKeys?: Readonly<Record<string, number>>
  }
  readonly versions: readonly MarketIndexVersion[]
}

/** One validated format-1 index. */
export interface MarketIndexDocument {
  readonly format: 1
  readonly title: MarketLocalizedText
  readonly description?: MarketLocalizedText
  readonly metadata?: {
    readonly categories?: Readonly<Record<string, { readonly title: MarketLocalizedText }>>
    readonly labels?: Readonly<Record<string, { readonly title: MarketLocalizedText }>>
    readonly sortKeys?: Readonly<Record<string, { readonly title: MarketLocalizedText; readonly order: 'asc' | 'desc' }>>
  }
  readonly plugins: readonly MarketIndexPlugin[]
}

/**
 * Every released version, newest first, derived from the commits that bumped `package.json`.
 * @param root - repository root; defaults to the directory that contains `scripts/`.
 */
export function releaseVersions(root?: string): MarketIndexVersion[]

/**
 * Build the whole index document from the repository's history.
 * @param root - repository root; defaults to the directory that contains `scripts/`.
 */
export function buildIndex(root?: string): MarketIndexDocument

/** Serialize an index exactly the way the committed file is written. */
export function serializeIndex(index: MarketIndexDocument): string

/**
 * Check an index document against format 1 and against the commits it names.
 * @param index - parsed index document.
 * @param options - repository root, and whether to verify each named commit.
 * @returns the problems found, in document order; empty when the index is usable.
 */
export function validateIndex(
  index: unknown,
  options?: { root?: string; checkCommits?: boolean },
): string[]

/**
 * Read the committed index file.
 * @param path - index file path; defaults to `market/index.json`.
 * @returns the parsed document, or undefined when the file does not exist.
 */
export function readCommittedIndex(path?: string): MarketIndexDocument | undefined
