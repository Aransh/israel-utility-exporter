# Contributing

## Before opening a pull request

```bash
npm install
npm run lint
npm run build
npm test
```

All three should pass. Tests stub `globalThis.fetch` with fake portal/IEC
servers, so no real credentials are needed to run them.

## Every PR should include

- **A version bump**, following [Semantic Versioning](https://semver.org/spec/v2.0.0.html):
  bugfix → patch, new metric/feature → minor, breaking change (a renamed or
  removed metric, config variable, etc.) → major. Run
  `npm version <version> --no-git-tag-version`, which bumps `package.json`
  and `package-lock.json` together — or edit manually like this, keeping
  both files' `version` field in sync:
  ```json
  // package.json and package-lock.json
  "version": "<version>",
  ```
- **A [`CHANGELOG.md`](CHANGELOG.md) entry** for the change, under a new `##
  [x.y.z] - YYYY-MM-DD` heading (see the existing entries for the expected
  level of detail — the *why*, not just the *what*). This becomes the release
  notes verbatim, so write it for someone deciding whether to upgrade.

Publishing the actual release (tagging, building and pushing the Docker
image) is a separate, maintainer-only step — not something a PR needs to
trigger or wait on.

For a dependency-update release, the maintainer can instead run the
**docker-release** workflow from `main` with the new tag and
**override_version** ticked: the workflow bumps
`package.json`/`package-lock.json` and updates `CHANGELOG.md` — promoting
`[Unreleased]` if it has content, otherwise generating a section from the
net change since the last tag — in one release commit pushed to `main`
before publishing, and tags that commit. It is off by default: unticked, any
mismatch between the tag, `package.json`, and `CHANGELOG.md` fails the run.
Keep `[Unreleased]` entries release-note-sized: whatever is there ships
verbatim as the GitHub release notes. The exception is a dependency-only
change (no runtime code since the last tag) with journal-length notes or
a no-impact claim contradicted by the runtime dependency/Docker diff —
then the workflow generates a concise, accurate section from the diff
instead of shipping the prose or failing.
Feature/fix PRs still carry their own bump and changelog entry as above;
the override path is for releases whose notes are just dependency updates.
Tick **dry_run** together with it to preview the release commit and notes
without committing, pushing, or publishing anything.
