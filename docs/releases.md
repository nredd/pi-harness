# Package publication

Each package has its own version in `packages/<name>/package.json`. [Publish](../.github/workflows/publish.yml) owns npm releases. Personal installation is independent of npm publication.

## Changelog fragments

For a user-visible change, add `packages/<name>/changes/<issue>.<category>.md`. Choose `added`, `changed`, `fixed`, `refactored`, `removed`, `deprecated` or `security`. Write one newline-terminated Markdown bullet with the matching issue link.

```markdown
- Accept longer commit subjects. ([#1761](https://github.com/nredd/pi-harness/issues/1761))
```

The packages hook validates fragments and computes a dry run. To prepare a release, run `make fold-changelog PACKAGE=dev-tools` with the intended directory name. Review the Unreleased entries and fragment deletions. Give the release a heading and leave a fresh `## [Unreleased]` section. Update the version, workspace development dependencies and root lock together. Review the result of `make check` on the release commit.

Publish resource-sampler first. Keep dev-tools and session-kit on their current exact npm release of the sampler until the new version is available. In a follow-up change, update their dependency pins and the nested registry entries in the root lock. Both packages check that they load the published copy.

## Release a package

1. Land the reviewed change on main. Confirm the package is public, has the intended name and version, and has an npm trusted publisher configured for `nredd/pi-harness`, workflow `publish.yml` and environment `npm`.
2. With publication approval, create the tag `@nredd/pi-<name>@<version>` at that commit and push just that tag. The workflow checks ancestry, selects one matching public workspace and requires the version to be absent from npm.
3. The tag invokes [CI](../.github/workflows/ci.yml) at that SHA. The full package matrix, the macOS job and the integration and context checks on both pinned and latest Pi must pass. The Linux x64 package job saves the selected archive and its SHA-512 digest after structural and external-consumer checks. Only the disposable latest Pi installation changes its SDK dependencies.
4. Only the npm environment job receives permission to request an identity token. It compares the archive with its digest, rechecks the packed identity, publishes those bytes with provenance and lifecycle scripts disabled, then compares npm's `dist.integrity` with the local SHA-512.

`@nredd/pi-test-lib` is private at `0.0.0`. For its first release, confirm ownership and trusted publishing, remove `private`, choose a real version and update consumers. Computer-use publication remains blocked while its native coverage is advisory. Its macOS distribution must include both tested architectures before publication is enabled.

## Handling a failure

Inspect the failed check and the exact tag SHA. A missing publication artifact requires a full run, including the producer. If the registry already has the version, inspect its integrity and provenance before taking any action. Correct a bad public release with a new reviewed version. Never replace a tag to point existing evidence at different code.
