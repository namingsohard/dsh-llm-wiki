/**
 * `market/index.json` is the update channel of this plugin: DSH's plugin market reads the
 * file straight out of the repository and offers an in-place update to the newest listed
 * version. A stale or unusable index therefore fails silently, in someone else's plugin
 * manager — so the file is checked here, together with the commits it names.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildIndex,
  readCommittedIndex,
  releaseVersions,
  serializeIndex,
  validateIndex,
} from '../scripts/market-index.mjs'
import type { MarketIndexDocument } from '../scripts/market-index.mjs'

const ROOT = process.cwd()
const INDEX_PATH = join(ROOT, 'market', 'index.json')

/** The generator reads git history; a source archive without `.git` cannot run these checks. */
const gitRepository = (() => {
  try {
    execFileSync('git', ['rev-parse', '--git-dir'], { cwd: ROOT, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }

/** Built once: every build walks git history, and the tests below only mutate copies of it. */
const built: MarketIndexDocument = gitRepository ? buildIndex(ROOT) : { format: 1, title: { en: '' }, plugins: [] }

/** A deep copy of an index document, so a test can break one member. */
function copy(index: MarketIndexDocument): MarketIndexDocument {
  return JSON.parse(JSON.stringify(index)) as MarketIndexDocument
}

/** The single plugin entry of this index. */
function only(index: MarketIndexDocument) {
  const [plugin] = index.plugins
  if (plugin === undefined) throw new Error('index lists no plugins')
  return plugin
}

describe.skipIf(!gitRepository)('market index', () => {
  it('ships a committed market/index.json', () => {
    const committed = readCommittedIndex(INDEX_PATH)
    expect(committed).toBeDefined()
    expect(committed?.format).toBe(1)
  })

  it('passes format 1 and names only commits this repository can install', () => {
    const committed = readCommittedIndex(INDEX_PATH)
    expect(committed).toBeDefined()
    // checkCommits also compares each named commit's manifest with the version it lists,
    // which is the obligation the Host's own validator explicitly cannot check.
    expect(validateIndex(committed, { root: ROOT })).toEqual([])
  })

  it('matches the committed file byte for byte, so a release cannot leave it behind', () => {
    const committed = readCommittedIndex(INDEX_PATH)
    expect(committed).toBeDefined()
    expect(serializeIndex(built)).toBe(readFileSync(INDEX_PATH, 'utf8'))
  })

  it('lists the manifest version newest first and nothing above it', () => {
    const committed = readCommittedIndex(INDEX_PATH)
    expect(committed).toBeDefined()
    const versions = only(committed!).versions.map(entry => entry.version)
    expect(versions[0]).toBe(manifest.version)
    expect(new Set(versions).size).toBe(versions.length)
  })

  it('publishes one Git-sourced plugin with a declared category', () => {
    const committed = readCommittedIndex(INDEX_PATH)!
    const plugin = only(committed)
    expect(plugin.name).toBe('dsh-llm-wiki')
    expect(plugin.repository?.url).toBe('https://github.com/namingsohard/dsh-llm-wiki')
    expect(committed.metadata?.categories).toHaveProperty('knowledge')
    expect(plugin.metadata?.category).toBe('knowledge')
    for (const entry of plugin.versions) {
      expect(entry.source.type).toBe('git')
      expect(entry.source.commit).toMatch(/^[0-9a-f]{40}$/u)
      expect(entry.engines.dsh).toBeTruthy()
      expect(entry.publishTimestamp).toBeGreaterThan(0)
    }
  })

  it('skips release commits that declare no DSH compatibility floor', () => {
    // 0.2.1 predates `engines.dsh`; listing it would claim it runs on any DSH release.
    const versions = releaseVersions(ROOT).map(entry => entry.version)
    expect(versions).not.toContain('0.2.1')
    expect(versions).toContain('0.4.0')
  })
})

describe.skipIf(!gitRepository)('market index validation', () => {
  it('rejects a commit that is not lowercase 40-hex', () => {
    const broken = copy(built)
    const version = only(broken).versions[0]!
    const problems = validateIndex({ ...broken, plugins: [{ ...only(broken), versions: [{ ...version, source: { ...version.source, commit: 'ABC' } }] }] }, { checkCommits: false })
    expect(problems).toEqual([expect.stringContaining('lowercase 40-hex-digit commit SHA')])
  })

  it('rejects versions that do not descend', () => {
    const broken = copy(built)
    const plugin = only(broken)
    const reordered = [...plugin.versions].reverse()
    const problems = validateIndex({ ...broken, plugins: [{ ...plugin, versions: reordered }] }, { checkCommits: false })
    expect(problems.some(problem => problem.includes('descending SemVer precedence'))).toBe(true)
  })

  it('rejects a duplicated version', () => {
    const broken = copy(built)
    const plugin = only(broken)
    const duplicated = [plugin.versions[0]!, plugin.versions[0]!]
    const problems = validateIndex({ ...broken, plugins: [{ ...plugin, versions: duplicated }] }, { checkCommits: false })
    expect(problems.some(problem => problem.includes('duplicates'))).toBe(true)
  })

  it('rejects a title without en', () => {
    const broken = copy(built)
    const problems = validateIndex({ ...broken, title: { zh: '知识库' } }, { checkCommits: false })
    expect(problems).toEqual([expect.stringContaining('must contain en')])
  })

  it('rejects an undeclared category', () => {
    const broken = copy(built)
    const plugin = only(broken)
    const problems = validateIndex({ ...broken, plugins: [{ ...plugin, metadata: { ...plugin.metadata, category: 'nope' } }] }, { checkCommits: false })
    expect(problems).toEqual([expect.stringContaining('references undeclared id "nope"')])
  })

  it('rejects a source that is not Git, and an engines range that is not SemVer', () => {
    const broken = copy(built)
    const plugin = only(broken)
    const version = plugin.versions[0]!
    const problems = validateIndex({
      ...broken,
      plugins: [{
        ...plugin,
        versions: [{ ...version, source: { type: 'npm' }, engines: { dsh: 'not a range' } }],
      }],
    }, { checkCommits: false })
    expect(problems).toEqual([
      expect.stringContaining('must be "git" for this index'),
      expect.stringContaining('must be a SemVer range'),
    ])
  })

  it('rejects a commit the repository does not contain', () => {
    const broken = copy(built)
    const plugin = only(broken)
    const version = plugin.versions[0]!
    const problems = validateIndex({
      ...broken,
      plugins: [{ ...plugin, versions: [{ ...version, source: { ...version.source, commit: 'f'.repeat(40) } }] }],
    }, { root: ROOT })
    expect(problems).toEqual([expect.stringContaining('is not a commit in this repository')])
  })
})
