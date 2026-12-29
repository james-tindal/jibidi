# jibidi

Publish a public npm package from GitHub Actions, then approve it locally with npm 2FA.

```sh
npx jibidi patch
```

Run this anywhere in the repository. jibidi uses the `package.json` at the Git root. You don't need to add jibidi as a dependency.

## Before your first release

1. Install Git, GitHub CLI (`gh`), Node.js 22.14.0 or later and a current npm CLI with `npm stage` and `npm trust github --allow-stage-publish` (tested locally with npm 11.21.3). Sign in with `gh auth login` and `npm login`. Check your accounts with `gh auth status` and `npm whoami`.
2. Use a GitHub repository with `origin` pointing to it and `main` as the default branch. Enable GitHub Actions. You need permission to push commits and workflows, dispatch workflows, delete the temporary `jibidi/release` branch and create releases. Repository rules must let GitHub Actions create that branch, fast-forward `main` and push version tags such as `v1.2.3`.
3. Use an npm account with 2FA and permission to create or maintain the package, configure trusted publishing and approve releases. No npm token or GitHub secret is needed. If `package.json` already specifies a repository, make sure it matches `origin`.
4. Check the package's `name`, `version`, and published files. The workflow installs dependencies and packs the package on Node.js 24. If the package needs a build, run it from `prepack` or `prepare`. To use a specific npm or pnpm version, set `packageManager` in `package.json`, for example `"packageManager": "npm@11.15.0"`. Without a pin, jibidi uses `npm ci` for `package-lock.json` or `npm-shrinkwrap.json`, and `pnpm install --frozen-lockfile` for `pnpm-lock.yaml`. If both managers have lockfiles, specify `packageManager` to disambiguate. With neither a pin nor a lockfile, jibidi uses pnpm.
5. Run your tests, then start on `main` with a clean working tree that includes the latest `origin/main`. On the first release, jibidi commits `.github/workflows/publish.yml` if it's missing. It won't overwrite an existing file. Before releasing with an older workflow, update it from jibidi's `dist/publish.yml`. It must support separate `prepare`, `stage` and `promote` dispatches. The `promote` job must run only when `inputs.phase == 'promote'`, never automatically after staging.

## Choose a version

```sh
npx jibidi current                 # Use the version in package.json
npx jibidi patch                   # 1.2.3 → 1.2.4
npx jibidi minor                   # 1.2.3 → 1.3.0
npx jibidi major                   # 1.2.3 → 2.0.0
npx jibidi 2.1.0                   # Set an exact version
npx jibidi 2.1.0-beta.1 --tag beta # Publish under the npm beta tag
```

Use `current` for a first release if `package.json` already has the version you want. Prereleases require `--tag`. This is an npm distribution tag, not the Git tag. jibidi records it in `publishConfig.tag` and removes it on a new release without `--tag`.

## What happens when you confirm

1. The CLI asks before pushing any unpushed work on `main`. It installs the workflow if needed. It doesn't bump the version or create a release commit locally.
2. **New package only:** jibidi asks to register the name using your npm login. It stages `0.0.0-bootstrap` from a temporary directory containing only a `package.json` with the name and version. npm creates a public `0.0.0-stage` placeholder. **Leave the bootstrap pending.** Your release is built and staged by GitHub Actions, not your machine.
3. If needed, jibidi asks to grant this repository's `publish.yml` permission to stage packages via [trusted publishing](https://docs.npmjs.com/trusted-publishers/). It doesn't request direct publishing permission.
4. **Prepare:** after checking for conflicting npm stages, the CLI dispatches `publish.yml` on `main`. GitHub Actions sets the version and npm tag, fills in missing repository metadata and commits `v<version>` on the temporary `jibidi/release` branch.
5. **Stage:** the first run dispatches `publish.yml` again on `jibidi/release`. This makes the release commit the source SHA recorded in npm provenance. The second run packs and stages the public package, then saves the stage ID as a workflow artifact.
6. **Approve:** jibidi waits for npm validation, checks the staging run and stage ID, and verifies that `main` is still at the release commit's parent and the tag is absent. Complete the local npm 2FA prompt to publish. The version bump is still only on `jibidi/release`.
7. **Promote:** only after npm confirms publication does jibidi dispatch `promote`. GitHub Actions verifies the release commit and published npm version, then advances `main` and creates the Git tag in one atomic push. If another commit has reached `main` or a conflicting tag exists, the push fails without replacing either ref.
8. After verifying the promoted refs, jibidi cleans up the first-release bootstrap if present (a separate 2FA prompt to reject only `0.0.0-bootstrap`), fast-forwards local `main`, deletes `jibidi/release` and creates the GitHub release.

## Resume an interrupted release

Run `npx jibidi current` from the same checkout. The CLI checks `jibidi/release` for a pending release even if local `package.json` still shows the previous version. Confirm the version when prompted. For a prerelease, repeat the original tag, for example `npx jibidi current --tag beta`.

- **First release interrupted:** Run `npx jibidi current` from the same checkout. jibidi keeps the bootstrap ID in local Git configuration (`jibidi.bootstrap`) until cleanup succeeds. If npm hasn't listed the release yet, wait and retry. If the release is already published, jibidi can finish cleanup without uploading or approving it again. Never approve the bootstrap or reject it before the real release is published. If the bootstrap upload succeeded but the ID wasn't saved, inspect `npm stage list <package> --json` and `npm stage view <id>` and reject the verified bootstrap manually only after publication.
- **Preparation or staging failed:** Check the failed step in GitHub Actions. If the temporary branch exists, `current` can retry staging from that commit. If preparation never created the branch or registered a bootstrap, repeat the original command.
- **Published on npm but Git promotion failed or was interrupted:** Leave `jibidi/release` in place. Repeat the original command or run `npx jibidi current`. Jibidi can retry promotion without staging or approving again. If `main` advanced or the tag conflicts, inspect the remote refs before proceeding; don't force-push over other work.
- **Approval interrupted:** Retry with `current` to resume a verified stage. If jibidi can't match the stage to the release commit, it stops without approving. Check the workflow artifact and `npm stage list <package> --json` before proceeding.
- **Stage rejected:** If the stage is gone and the version is unpublished, retry with `current` to stage it again.
- **Published on npm but missing the GitHub release:** Run `current` or specify the exact published version. jibidi uses the existing remote Git tag to finish the GitHub release. It won't republish the package or recreate a missing tag.
