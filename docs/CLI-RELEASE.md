# Harness Arena CLI 0.1.0 · draft release

This candidate packages the local CLI, its five internal runtime packages and the offline demo fixtures.
Normal npm dependencies install from the registry. The web app and database are separate.
This is a local archive. No registry release is required.

## Build from the repository root

Use Node 22+, npm, Git and the pnpm version in package.json.

```sh
pnpm install --frozen-lockfile
pnpm build:packages
npm run pack:cli
```

## Smoke test from an empty directory

Copy the resulting archive to an empty directory, then run

```sh
npm install --ignore-scripts ./harness-arena-0.1.0.tgz
npx --no-install arena demo
npx --no-install arena agents
```

The demo must complete both sides without an agent login. It replays fixtures.
The agents command detects binaries and versions. It cannot confirm account access.
See [live comparison](RULES-COMPARISON.md) and [adapter limits](ADAPTERS.md).

Only run live tasks in a disposable environment with trusted inputs. Some adapters run
with broad permissions. Local-only mode disables Arena uploads, not provider requests.
Cloud execution and paid tiers are outside this release.
