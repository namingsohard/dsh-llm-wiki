#!/usr/bin/env node
/**
 * Generates `market/index.json` — the format-1 plugin market index that DSH's plugin
 * market reads straight out of this repository.
 *
 * An index entry names an exact commit per version, so a listed version is installable
 * without npm: `marketInstallTarget()` turns it into
 * `git+https://github.com/namingsohard/dsh-llm-wiki.git#<commit>`. A copy installed that
 * way (a pinned Git dependency) is the one shape the Host offers an in-place 「更新」 for,
 * which is why this file exists at all: the repository publishes the update channel the
 * plugin manager cannot discover on its own.
 *
 * Which commits become versions — each rule exists so the index never promises a commit
 * that cannot be installed or whose DSH compatibility is unknown:
 *
 *   1. the commit changed `package.json` (this repository bumps the version in the same
 *      commit it releases), and it is the newest commit carrying that version;
 *   2. the version is exact SemVer;
 *   3. the manifest declares `engines.dsh`, the compatibility floor the market checks —
 *      versions without one would claim to run on any DSH release;
 *   4. the commit carries the build it ships (`lib/index.js`, `lib/client.js`), because
 *      `lib/` is committed here and a consumer installs the commit as-is.
 *
 * Usage:
 *   node scripts/market-index.mjs            # rewrite market/index.json
 *   node scripts/market-index.mjs --check    # verify the committed file, exit 1 on drift
 *
 * `--check` also requires the manifest's current version to be the newest listed one, so
 * a release cannot leave the index behind.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_INDEX_PATH = join(ROOT, 'market', 'index.json')

/** The package this index lists. */
const PACKAGE_NAME = 'dsh-llm-wiki'
/** Canonical https repository URL: no credentials, query, or fragment (format 1 rule). */
const REPOSITORY_URL = 'https://github.com/namingsohard/dsh-llm-wiki'
/** The build a consumer installs must be committed, not produced at install time. */
const SHIPPED_FILES = ['lib/index.js', 'lib/client.js']
/** Longest timestamp format 1 accepts, in Unix seconds. */
const MAX_PUBLISH_TIMESTAMP = 1e11

/** Ordering and range checks use the same library the Host validates with. */
const { valid: validVersion, validRange, rcompare } = semver

const TITLE = { en: 'dsh-llm-wiki', zh: 'dsh-llm-wiki' }
const DESCRIPTION = {
  en: 'Agent semantic memory for DeepSeek Harness: a file-based Markdown wiki with knowledge routing, incremental mutation, a self-maintaining link graph, and linting.',
  zh: '为 DeepSeek Harness 提供文件型 Markdown wiki 语义记忆：知识路由、增量变更、自维护链接图与 lint。',
}
const CATEGORY = { id: 'knowledge', title: { en: 'Knowledge & memory', zh: '知识与记忆' } }

const LANGUAGE_ID = /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/u
const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u
const COMMIT = /^[0-9a-f]{40}$/u
const PATH_SEGMENT = /^[A-Za-z0-9._@+-]+$/u

/* ------------------------------------------------------------------- git */

function git(root, args, { allowFailure = false } = {}) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    if (allowFailure) return null
    const stderr = error instanceof Error && 'stderr' in error ? String(error.stderr).trim() : String(error)
    throw new Error(`git ${args.join(' ')} failed: ${stderr}`)
  }
}

function fileAt(root, commit, path) {
  return git(root, ['cat-file', '-e', `${commit}:${path}`], { allowFailure: true }) !== null
}

/* --------------------------------------------------------------- versions */

/**
 * Every released version, newest first, derived from the commits that bumped the manifest.
 * @param root - repository root.
 * @returns the version records, before presentation metadata is added.
 */
export function releaseVersions(root = ROOT) {
  const log = git(root, ['log', '--format=%H%x09%ct', '--', 'package.json'])
  const planned = new Set()
  const versions = []
  for (const line of log.split('\n')) {
    if (line.trim() === '') continue
    const [commit, seconds] = line.split('\t')
    const manifest = JSON.parse(git(root, ['show', `${commit}:package.json`]))
    const version = manifest.version
    if (typeof version !== 'string' || validVersion(version) === null) continue
    // `git log` is newest first, so the first commit carrying a version released it.
    if (planned.has(version)) continue
    planned.add(version)
    const range = manifest.engines?.dsh
    if (typeof range !== 'string' || validRange(range) === null) continue
    if (!SHIPPED_FILES.every(file => fileAt(root, commit, file))) continue
    versions.push({
      version,
      publishTimestamp: Number(seconds),
      source: { type: 'git', url: REPOSITORY_URL, commit },
      engines: { dsh: range },
    })
  }
  return versions.sort((left, right) => rcompare(left.version, right.version))
}

/**
 * Build the whole index document.
 * @param root - repository root.
 * @returns a format-1 index for this package.
 */
export function buildIndex(root = ROOT) {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  return {
    format: 1,
    title: { ...TITLE },
    description: { ...DESCRIPTION },
    metadata: { categories: { [CATEGORY.id]: { title: { ...CATEGORY.title } } } },
    plugins: [
      {
        name: PACKAGE_NAME,
        title: { ...TITLE },
        description: { ...DESCRIPTION },
        author: typeof manifest.author === 'string' ? manifest.author : undefined,
        repository: { url: REPOSITORY_URL },
        metadata: {
          category: CATEGORY.id,
          keywords: Array.isArray(manifest.keywords) ? manifest.keywords.filter(keyword => typeof keyword === 'string') : [],
        },
        versions: releaseVersions(root),
      },
    ],
  }
}

/** Serialize an index exactly the way the committed file is written. */
export function serializeIndex(index) {
  return `${JSON.stringify(index, null, 2)}\n`
}

/* ------------------------------------------------------------- validation */

/**
 * Check an index document against format 1 and against the commits it names.
 *
 * The Host's `parseMarketIndex` is authoritative and rejects the first violation; this
 * mirror reports every problem it can find, and adds the generator obligations the Host
 * cannot check (the commit exists, its manifest agrees, and it ships the build).
 * @param index - parsed index document.
 * @param options - repository root, and whether to verify each named commit.
 * @returns the problems found, in document order; empty when the index is usable.
 */
export function validateIndex(index, { root = ROOT, checkCommits = true } = {}) {
  const problems = []
  const problem = (path, reason) => problems.push(`${path}: ${reason}`)

  const localized = (value, path) => {
    if (typeof value === 'string') return value.trim() === '' ? problem(path, 'must not be blank') : true
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return problem(path, 'must be a string or a language map')
    let ok = true
    for (const [language, text] of Object.entries(value)) {
      if (!LANGUAGE_ID.test(language)) { problem(`${path}.${language}`, 'must be keyed by a lowercase language id'); ok = false }
      if (typeof text !== 'string' || text.trim() === '') { problem(`${path}.${language}`, 'must not be blank'); ok = false }
    }
    if (!Object.hasOwn(value, 'en')) { problem(path, 'must contain en'); ok = false }
    return ok
  }

  if (typeof index !== 'object' || index === null || Array.isArray(index)) {
    return ['$: must be an object']
  }
  if (index.format !== 1) problem('$.format', 'must be 1')
  localized(index.title, '$.title')
  if (Object.hasOwn(index, 'description')) localized(index.description, '$.description')

  const categories = index.metadata?.categories ?? {}
  for (const [id, declaration] of Object.entries(categories)) {
    if (id === '') problem('$.metadata.categories', 'must not declare an empty id')
    localized(declaration?.title, `$.metadata.categories.${id}.title`)
  }

  const plugins = index.plugins
  if (!Array.isArray(plugins) || plugins.length === 0) {
    problem('$.plugins', 'must be a non-empty array')
    return problems
  }
  const names = new Set()
  plugins.forEach((plugin, position) => {
    const at = `$.plugins[${position}]`
    if (typeof plugin?.name !== 'string' || !PACKAGE_NAME_PATTERN.test(plugin.name)) problem(`${at}.name`, 'must be a valid npm package name')
    else if (names.has(plugin.name)) problem(`${at}.name`, `duplicates ${plugin.name}`)
    else names.add(plugin.name)
    if (Object.hasOwn(plugin ?? {}, 'title')) localized(plugin.title, `${at}.title`)
    if (Object.hasOwn(plugin ?? {}, 'description')) localized(plugin.description, `${at}.description`)
    if (plugin?.repository !== undefined) {
      const url = plugin.repository?.url
      if (typeof url !== 'string' || !/^https?:\/\/[^/]+\/[^/]+\/[^/]/u.test(url)) problem(`${at}.repository.url`, 'must be an absolute repository URL')
    }
    if (plugin?.metadata?.category !== undefined && !Object.hasOwn(categories, plugin.metadata.category)) {
      problem(`${at}.metadata.category`, `references undeclared id ${JSON.stringify(plugin.metadata.category)}`)
    }
    if (plugin?.metadata?.keywords !== undefined && !Array.isArray(plugin.metadata.keywords)) problem(`${at}.metadata.keywords`, 'must be an array')

    const versions = plugin?.versions
    if (!Array.isArray(versions) || versions.length === 0) {
      problem(`${at}.versions`, 'must be a non-empty array')
      return
    }
    const seen = new Set()
    let previous = null
    versions.forEach((entry, index2) => {
      const path = `${at}.versions[${index2}]`
      const version = entry?.version
      if (typeof version !== 'string' || validVersion(version) === null) problem(`${path}.version`, 'must be exact SemVer')
      else if (seen.has(version)) problem(`${path}.version`, `duplicates ${version}`)
      else seen.add(version)
      if (typeof version === 'string' && validVersion(version) !== null) {
        if (previous !== null && rcompare(previous, version) >= 0) problem(`${path}.version`, `must sort after ${previous} in descending SemVer precedence`)
        previous = version
      }
      const stamp = entry?.publishTimestamp
      if (!Number.isInteger(stamp) || stamp < 0 || stamp >= MAX_PUBLISH_TIMESTAMP) {
        problem(`${path}.publishTimestamp`, 'must be an integer number of Unix seconds in [0, 10^11)')
      }
      const source = entry?.source
      const sourceUrl = typeof source?.url === 'string' ? source.url : undefined
      if (source?.type !== 'git') problem(`${path}.source.type`, 'must be "git" for this index')
      else {
        const url = source.url
        if (typeof url !== 'string' || !URL.canParse(url)) problem(`${path}.source.url`, 'must be an absolute URL')
        else if (new URL(url).protocol !== 'https:') problem(`${path}.source.url`, 'must use https:')
        else if (url.includes('?') || url.includes('#')) problem(`${path}.source.url`, 'must not contain a query or fragment')
        else if (!/^(?:\/[^/]+){2,}$/u.test(new URL(url).pathname)) problem(`${path}.source.url`, 'must name a repository with at least two path segments')
        if (typeof source.commit !== 'string' || !COMMIT.test(source.commit)) problem(`${path}.source.commit`, 'must be a lowercase 40-hex-digit commit SHA')
        if (source.path !== undefined) {
          const segments = String(source.path).split('/')
          if (segments.some(segment => segment === '.' || segment === '..' || !PATH_SEGMENT.test(segment))) problem(`${path}.source.path`, 'must be a relative directory')
        }
      }
      const range = entry?.engines?.dsh
      if (typeof range !== 'string' || validRange(range) === null) problem(`${path}.engines.dsh`, 'must be a SemVer range')
      else if (range.startsWith('workspace:')) problem(`${path}.engines.dsh`, 'must not be a workspace: range')

      if (!checkCommits || typeof version !== 'string' || typeof source?.commit !== 'string' || !COMMIT.test(source.commit)) return
      if (typeof sourceUrl === 'string' && sourceUrl !== REPOSITORY_URL) problem(`${path}.source.url`, `must be ${REPOSITORY_URL}`)
      if (!fileAt(root, source.commit, 'package.json')) {
        problem(`${path}.source.commit`, `${source.commit} is not a commit in this repository`)
        return
      }
      const manifest = JSON.parse(git(root, ['show', `${source.commit}:package.json`]))
      if (manifest.version !== version) problem(`${path}.source.commit`, `${source.commit} declares ${JSON.stringify(manifest.version)}, not ${version}`)
      if (typeof range === 'string' && manifest.engines?.dsh !== range) problem(`${path}.engines.dsh`, `${source.commit} declares ${JSON.stringify(manifest.engines?.dsh)}`)
    })
  })
  return problems
}

/**
 * Read the committed index file.
 * @param path - index file path.
 * @returns the parsed document, or undefined when the file does not exist.
 */
export function readCommittedIndex(path = DEFAULT_INDEX_PATH) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

/* -------------------------------------------------------------------- cli */

function main(argv, root = ROOT) {
  const check = argv.includes('--check')
  const target = join(root, 'market', 'index.json')
  const built = buildIndex(root)
  const problems = validateIndex(built, { root })

  if (built.plugins[0].versions.length === 0) problems.unshift('$.plugins[0].versions: no release commit qualifies')
  const newest = built.plugins[0].versions[0]
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  if (newest !== undefined && manifest.version !== newest.version) {
    problems.push(`package.json: ${manifest.version} is not the newest listed version (${newest.version}); commit the release before generating the index`)
  }

  if (check) {
    const committed = readCommittedIndex(target)
    if (committed === undefined) problems.push('market/index.json: missing')
    else if (serializeIndex(built) !== readFileSync(target, 'utf8')) problems.push('market/index.json: stale; run node scripts/market-index.mjs')
  }

  if (problems.length > 0) {
    for (const problem of problems) console.error(`market-index: ${problem}`)
    return 1
  }
  const text = serializeIndex(built)
  if (!check) {
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, text, 'utf8')
    console.log(`market-index: wrote market/index.json (${built.plugins[0].versions.length} versions, newest ${newest.version})`)
  } else {
    console.log(`market-index: market/index.json is current (${built.plugins[0].versions.length} versions, newest ${newest.version})`)
  }
  return 0
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
