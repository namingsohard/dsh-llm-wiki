import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';import { describe, expect, it } from 'vitest';
import { announceHostCompat, COMPOSED_AGAINST_HOST, hostCompatNotice, hostRuntimeVersion } from '../src/host-compat.js';

/**
 * The activation breadcrumb that stands in for an upper bound on `engines.dsh`.
 *
 * Two properties matter, and both are cheap to lose: the probe must answer with
 * the **host's** version (never this package's pinned `@deepseek-ai/*`
 * devDependency), and it must be **silent** rather than wrong or loud when the host
 * cannot be identified — the whole reason the range has no ceiling is that nobody
 * wants a plugin that refuses to start.
 */

/** The repo's own root, which is also where the pinned devDependencies live. */
const ownRoot = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));

/** A `pluginPackages` service stub, as the host would provide it. */
const serviceReturning = (version: unknown) => ({
  get(name: string, strict?: boolean) {
    if (name !== 'pluginPackages') {
      if (strict === false) return undefined;
      throw new Error(`Service not found: ${name}`);
    }
    return { packageOf: () => ({ version }) };
  },
});

describe('host compatibility breadcrumb', () => {
  it('names the release the manifest floor was measured on', () => {
    expect(COMPOSED_AGAINST_HOST).toBe('0.2.1-rc.2');
  });

  it('takes the host service when the host provides one', () => {
    expect(hostRuntimeVersion(serviceReturning('0.3.0-rc.1'))).toBe('0.3.0-rc.1');
  });

  it('ignores a service that answers with nothing usable', () => {
    for (const version of [undefined, '', 42, null]) {
      // Nothing resolvable here either, so the answer is "unknown", not a guess.
      expect(hostRuntimeVersion(serviceReturning(version))).toBeUndefined();
    }
  });

  it('never mistakes its own pinned devDependency for the host', () => {
    // This checkout resolves @deepseek-ai/dsh-tools to its own devDependency
    // (0.1.7-rc.2). Reporting that would be worse than reporting nothing: it is
    // older than the floor, so a real 0.2.x host would look unverified forever.
    const manifest = JSON.parse(readFileSync(join(ownRoot, 'node_modules', '@deepseek-ai', 'dsh-tools', 'package.json'), 'utf8')) as { version: string };
    const reported = hostRuntimeVersion();
    expect(reported, `a version read out of this checkout leaked: ${reported}`).not.toBe(manifest.version);
  });

  it('says nothing about a host it could not identify', () => {
    expect(hostCompatNotice(undefined)).toBeUndefined();
    expect(hostCompatNotice(hostRuntimeVersion())).toBeUndefined();
  });

  it('says nothing about the release it was composed against', () => {
    expect(hostCompatNotice(COMPOSED_AGAINST_HOST)).toBeUndefined();
  });

  it('points at the audit for any other release', () => {
    const notice = hostCompatNotice('0.3.0');
    expect(notice).toContain('0.3.0');
    expect(notice).toContain(COMPOSED_AGAINST_HOST);
    expect(notice).toContain('pnpm compat 0.3.0');
    // A breadcrumb, not an alarm: nothing here stops the plugin from working.
    expect(notice).toMatch(/loads because engines\.dsh carries no upper bound/);
  });

  it('cannot break activation', () => {
    const lines: string[] = [];
    const logger = { info: (message: string) => lines.push(message) };
    expect(() => announceHostCompat({ get: () => { throw new Error('service exploded'); }, logger })).not.toThrow();
    expect(() => announceHostCompat({})).not.toThrow();
    expect(() => announceHostCompat({ get: serviceReturning('0.9.9').get, logger: undefined })).not.toThrow();
    expect(lines.every((line) => !line.includes('service exploded'))).toBe(true);
  });

  it('logs exactly the notice when the host is a different release', () => {
    const lines: string[] = [];
    announceHostCompat({ get: serviceReturning('0.9.9').get, logger: { info: (message: string) => lines.push(message) } });
    expect(lines).toEqual([hostCompatNotice('0.9.9')]);
  });

  it('is silent on the host this plugin was composed against', () => {
    const lines: string[] = [];
    announceHostCompat({ get: serviceReturning(COMPOSED_AGAINST_HOST).get, logger: { info: (message: string) => lines.push(message) } });
    expect(lines).toEqual([]);
  });

  it('probes packages that are all the same version on a real host tree', () => {
    // The probes assume the whole @deepseek-ai/dsh-* train is co-versioned. Assert
    // that against an extracted host if one is on disk, and skip politely if not:
    // .compat/ is scratch and gets cleaned.
    const fetched = join(ownRoot, '.compat');
    const versions = existsSync(fetched)
      ? readdirSync(fetched).filter((name) => /^\d+\.\d+\.\d+/.test(name) && existsSync(join(fetched, name, 'dsh-app-boot')))
      : [];
    for (const version of versions) {
      const names = readdirSync(join(fetched, version)).filter((name) => name.startsWith('dsh-'));
      const seen = names.map((name) => (JSON.parse(readFileSync(join(fetched, version, name, 'package.json'), 'utf8')) as { version: string }).version);
      expect(new Set(seen).size, `${version}: ${names.join(', ')} drifted apart`).toBe(1);
    }
  });
});
