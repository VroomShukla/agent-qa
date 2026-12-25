# Releasing Veriqo

This guide is for maintainers. It covers versioning, changelog maintenance, Git tags, GitHub Releases, and npm publication.

## Current release status

Veriqo 0.1.0 is the planned first public release. It is not yet tagged, released, or published on npm. Do not use the publication steps in this guide until the release is approved and the manual prerequisites are complete.

Before the first release, the maintainer must also resolve the Code of Conduct enforcement contact blocker listed in [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) and configure the repository settings required for release protection and private vulnerability reporting.

## Versioning policy

- Use Semantic Versioning.
- Before 1.0.0, bump the minor version for new features and breaking changes, and bump the patch version for backward-compatible fixes.
- Declare 1.0.0 only when CLI commands, JSON shapes, error codes, configuration schema, and local storage formats are considered stable.
- After 1.0.0, use standard Semantic Versioning.
- Use prerelease versions such as `0.2.0-rc.1` for release candidates. Publish prereleases under the npm `next` channel. Publish stable versions under `latest`.
- Keep `HOOK_RUNTIME_VERSION` separate from the package version. Increment it only when generated hooks must refresh, as [Contributing](CONTRIBUTING.md) requires.

## Changelog rules

- Follow Keep a Changelog categories: Added, Changed, Fixed, Security, Deprecated, Removed.
- Use ISO dates in release headings.
- Keep entries user-facing. Do not include internal-only refactors, secrets, or machine-specific paths.
- The current `CHANGELOG.md` entry is `## 0.1.0 - Unreleased` because the first release is not cut. In the release PR, replace `Unreleased` with the actual release date.
- After the release, add an empty `## Unreleased` section at the top for future changes.
- Do not date an entry or call a version released before its npm and GitHub release are complete.

## Tags, GitHub Releases, and npm versions

- Use the same version everywhere: `package.json` `X.Y.Z`, `package-lock.json` `X.Y.Z`, `CHANGELOG.md` `## X.Y.Z - YYYY-MM-DD`, npm `veriqo@X.Y.Z`, Git tag `vX.Y.Z`, and GitHub Release tag `vX.Y.Z`.
- The tag and npm package must come from the same reviewed commit on `main`.
- Do not move or reuse a tag or an npm version. npm versions are immutable.
- Publish stable versions with the npm `latest` channel. Use `next` only for prereleases.
- Mark prerelease GitHub Releases as pre-release.
- Keep release publishing manual until a separate approved task adds trusted publishing. Do not store an npm token in the repository.

## Release checklist

1. Confirm the Code of Conduct enforcement contact is filled in and all release-blocking repository settings are configured.
2. Open a release PR that updates the version in `package.json` and `package-lock.json`, replaces `Unreleased` with the release date in `CHANGELOG.md`, and removes the "not yet published on npm" notes from `README.md`, `docs/quickstart.md`, and `docs/upgrading.md` for the first release. Update the tests that check those notes.
3. Run `npm run build`, `npm run test:offline`, `npm run test:package`, `npm test`, and `git diff --check`. Merge only after all required CI checks pass on `main`.
4. From a clean checkout of the release commit, confirm `git status` is clean and the required CI checks for that commit passed.
5. Run `npm pack --json` and inspect the tarball. Confirm it excludes `test/`, `.github/`, `.agent-qa/`, `sources/`, local state, lockfiles, and secrets. Confirm a clean install reports the expected version.
6. Create an annotated tag on the release commit:

   ```sh
   git tag -a vX.Y.Z -m "Veriqo vX.Y.Z"
   git push origin vX.Y.Z
   ```

7. Create a draft GitHub Release from that tag. Use title `Veriqo X.Y.Z` and write notes from the changelog. Keep the release as a draft while npm is verified.
8. Log in to npm with two-factor authentication and publish from the clean tagged checkout:

   ```sh
   npm publish --access public
   ```

   Do not publish from a dirty tree or another commit. Do not store npm credentials in the repository.
9. Verify the registry entry and a clean install:

   ```sh
   npm view veriqo@X.Y.Z version dist.tarball dist-tags
   ```

   Confirm the installed `veriqo --version` output matches `X.Y.Z`.
10. Publish the GitHub Release draft. Confirm the tag, notes, and release status.
11. After release, add an empty `## Unreleased` section at the top of `CHANGELOG.md`. Confirm the docs no longer say the release is unpublished.

## Release notes

Each GitHub Release should contain:

- A short summary of user-visible changes.
- Highlights and notable fixes.
- Install and upgrade notes, including hook refresh steps when needed.
- Breaking changes and migration notes.
- Security notes when relevant.
- Known limitations.
- A link to the full changelog and npm package.

Start from `CHANGELOG.md`. The `.github/release.yml` file categories help shape generated draft notes, but final notes stay manually edited. Do not publish raw commit lists unchanged.

## Rollback

- If a published npm version is faulty, deprecate it with `npm deprecate` and publish a patch version.
- Do not delete or move a published tag.
- If a draft release has not been published and npm has not been published, correct the draft before release.
- Add a GitHub Release note or a new patch release that explains the fix.
