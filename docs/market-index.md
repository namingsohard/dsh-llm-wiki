# The market index: this plugin's update channel

DSH can update an installed plugin in place — the plugin page grows a 「更新」 button and a
new version arrives without uninstalling anything. That button is not free-form: the Host
decides per bundle whether it exists at all, and it only exists for three shapes of
installation.

| Shape | `BundleInfo.update` | Where 「更新」 appears |
|---|---|---|
| A bundle the installation itself ships in its official catalog | `installTarget` from `officialBundleInstallTarget()` | Plugin page, version list |
| A registry dependency under its own package name | `'registry'` | Plugin page, version list |
| A Git dependency **pinned to one full commit** | `'git'` | A market index's version row, or a contributed tab |

`updateRefusal()` in `@deepseek-ai/dsh-plugin-manager` is the gate: a bundle is updatable
only when it is an installed, non-official, profile bundle with a semver manifest version,
no plugin-management role, and a source that is either a registry spec under its own name
or a Git spec whose fragment is exactly one 40-hex commit. This package is not published to
npm, so the registry shape is unavailable; and a branch spec
(`github:namingsohard/dsh-llm-wiki`, which is what the README's install command writes)
carries no commit, so `pinnedGitOrigin()` returns undefined and the bundle never gets an
`update` field at all. Branch specs mean "resolve HEAD again", which the manager will not do
behind the user's back: nothing discovers new commits for it.

The third shape has no such blind spot, because **the chart of versions lives in a file**.
DSH's plugin market reads a [format 1](../market/index.json) index — over HTTP(S), or
straight out of a Git repository — and every version it lists names the exact commit that
provides it. So this repository ships `market/index.json`: the index is the release chart,
`main` is the channel, and the market turns each new entry into an update for whoever
installed a pinned commit.

## What the file promises

An index entry that cannot be installed is worse than no entry, so `market/index.json` is
generated from git history rather than written by hand, and only four rules decide what may
appear in it:

1. **It is a release commit.** The commit changed `package.json` (this repository bumps the
   version in the commit it releases) and it is the newest commit carrying that version.
2. **The version is exact SemVer.**
3. **The manifest declares `engines.dsh`.** A version without that range would claim to run
   on every DSH release ever; the market's compatibility check would have nothing to check.
   That is why the chart starts at 0.4.0 and not at 0.2.1.
4. **The commit ships its build.** `lib/index.js` and `lib/client.js` must exist in the
   commit, because `lib/` is committed here and a consumer installs the commit as-is — DSH
   never builds a plugin.

`publishTimestamp` is the release commit's commit time, in Unix seconds.

## Commands

```powershell
node scripts/market-index.mjs            # rewrite market/index.json
node scripts/market-index.mjs --check    # verify the committed file; exit 1 on drift
```

Run it **after** the release commit exists — the newest listed version must be the manifest
version, and its entry points at that commit, so a version can only be charted once it is
in history. The normal order is therefore: commit the release, generate, commit the index.

`--check` is what keeps the chart honest; `test/market-index.test.ts` runs the same
validation (format 1 rules plus the two obligations the Host's own validator explicitly
cannot check: the commit exists, and its manifest declares the listed version and range).

## Installing and updating

The index address is a Git address, so the market clones the repository and reads the file
itself — no hosting, no publish step, and a new release is visible as soon as `main` moves
(market document caches honor `cacheTtlMs`, ten minutes by default):

```
git+https://github.com/namingsohard/dsh-llm-wiki.git?path=market/index.json&ref=main
```

Setup, once:

1. Enable the plugin market (`@deepseek-ai/dsh-plugin-market-bundle`); the shipped profiles
   do not enable it by default, and it brings the 发现 page.
2. Add the address above to the market's indexes (设置 → 插件市场 → 索引, or
   `pluginMarket.setIndexes`). It can also live in the profile as a patch entry, which is
   what survives a reinstall of the app:

   ```yaml
   - id: plugin-market
     config:
       indexes:
         - 'git+https://github.com/namingsohard/dsh-llm-wiki.git?path=market/index.json&ref=main'
   ```

   `indexes` is a volatile option — the running market takes it at mount, so a change
   applies on the next start (the in-market index editor applies immediately).
3. Switch this installation from the branch spec to a pinned commit **once**. A copy
   installed from a branch is not "installed from a Git commit", so the market offers
   *install* rather than *update* for it. Either uninstall it in the plugin page and install
   it again from the market (the market installs exactly
   `git+https://github.com/namingsohard/dsh-llm-wiki.git#<commit>`), or do it in one step:

   ```powershell
   dsh plugin --profile desktop add 'git+https://github.com/namingsohard/dsh-llm-wiki.git#<commit>'
   ```

After that, every release is a click: the market lists the newer version, and 「更新」
replaces the copy in place through the manager's own remove–install–restore path, which
rolls back if the new version fails to load.

Agents get the same channel without the UI: the `plugin_market` tool lists a plugin's
versions with the exact `install_bundle` target per version, so
`plugin_manager action:"install_bundle" target:"git+https://github.com/namingsohard/dsh-llm-wiki.git#<commit>"`
updates the installation headlessly.

## Why not npm

Publishing to the public registry would give the registry shape and a version list in the
plugin page itself, with no setup at all — that remains a reasonable second channel if this
package is ever published. It is not needed for updates: a registry spec only decides *how*
the manager learns about new versions, and the market index answers the same question from
a file in this repository, which keeps releases to one `git push`.
