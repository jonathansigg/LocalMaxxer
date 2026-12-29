# Branch rules

`main.json` is a GitHub ruleset for the default branch. GitHub does not apply it by itself.

## Import

Merge the CI workflow (`.github/workflows/ci.yml`) first, or the required checks never report.

Then open **Settings → Rules → Rulesets → New ruleset → Import a ruleset** and pick `main.json`.

## What it enforces

- Changes reach `main` only through a pull request, merged by squash. The pull request title becomes the commit message.
- The CI checks `app` and `engine` (Linux, macOS, Windows) must pass.
- Review conversations must be resolved. No approval is required, so a sole maintainer can merge.
- `main` cannot be force pushed or deleted.

Nobody can bypass these rules, administrators included. A direct push, for example to sync a fork with its upstream, needs **Repository admin** added to the bypass list first.

If a job in `ci.yml` is renamed, update the check names here and in the imported ruleset.
