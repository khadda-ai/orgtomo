# How a version is released

This page is for maintainers, and for anyone who wants to know what a version number of Orgtomo stands for.

## Branches

| Branch | What it holds |
|---|---|
| `main` | What users install. Every commit is a released state |
| `develop` | Where work lands. It always passes CI |
| `release/vX.Y.Z` | One branch per version. It is kept for good, so that any version can be installed by name |
| `feat/...`, `fix/...`, `docs/...`, `chore/...` | Short-lived work, merged into `develop` by a pull request |

Nobody pushes to `main` or `develop`. Every change arrives through a pull request, also from a maintainer. Rulesets enforce this: a pull request, green checks on Node.js 22 and 24, no force push, no deletion. Release tags cannot be moved or deleted.

## Version numbers

Orgtomo follows [Semantic Versioning](https://semver.org). Before 1.0:

- a version that changes a habit of users (a contract asks for more, a default changes, a workspace has to be upgraded) raises the minor number;
- everything else raises the patch number.

Each change of that kind is listed under "Changed" in [CHANGELOG.md](../CHANGELOG.md) and, when a workspace has to be upgraded, in [MIGRATION.md](MIGRATION.md).

## Before a version goes out

| Check | Command | What it shows |
|---|---|---|
| The test suite | `npm test` | Every test file, offline. The network and the real Salesforce CLI are refused inside the suite |
| Cross-references | `npm run check` | Stages, gates, agents, skills and commands agree with each other and with the pages |
| Publication preflight | `npm run preflight` | Branch state, private text, secrets, and the contents of the package |
| The package | part of `npm test` | The packed files are unpacked in another folder and run from there |
| One version everywhere | part of `npm test` | `package.json`, the plugin, the marketplace file, the changelog and the README name the same version |
| The code scan | runs on GitHub | CodeQL reads the code of the pull request into `main`. A finding is repaired before the merge. It is not dismissed to get a green check |

CI runs the first two on Node.js 22 and on Node.js 24 for every pull request and for every push to `develop` and `main`. The code scan runs on the pull request into `main`, so its findings arrive late: open that pull request early when a version is large.

[VERIFICATION.md](VERIFICATION.md) is updated with every version. It says what was tested, with what, and what was not. A version does not claim more than that page.

## Steps

1. Work for the version lands on `develop` through pull requests.
2. The version branch `release/vX.Y.Z` holds the version. It is merged into `develop` with a merge commit, so that the branch stays part of the history.
3. A pull request `develop` into `main`, titled `release: vX.Y.Z`. Its text is the changelog section of the version. It is merged with a merge commit after CI and the code scan are green. The date of the version in the changelog is the day of this merge. It is never squashed: `main` and `develop` have to share their history.
4. The merge commit on `main` gets the annotated tag `vX.Y.Z`, and a GitHub release with the notes of the version.
5. `release/vX.Y.Z` is moved forward to the released commit. It is never forced.
6. `main` is merged back into `develop`, so that both branches hold the same commits.

A fix after a release follows the same path: a branch, a pull request, a new patch version.

## The pinned Salesforce plugins

Orgtomo installs the Salesforce skills of [forcedotcom/sf-skills](https://github.com/forcedotcom/sf-skills) as separate plugins, pinned to one commit in `sf-skills.lock` and in the marketplace file. The pin moves only after the new pair was read, compared and tried with one real ticket in a sandbox. Until then the newer pair is described next to the pin and is not in force. See [CONTRIBUTING.md](../CONTRIBUTING.md#moving-the-salesforce-skills-pin).

## Installing a fixed version

```bash
npm install -g github:khadda-ai/orgtomo#release/v0.4.0
```

Replace the version in the name of the branch. Without a name, the command installs what is on `main`.
