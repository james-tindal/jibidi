# jibidi

Publish a public npm package from GitHub Actions, then approve it locally with npm 2FA.

```sh
npx jibidi patch
```

Run this anywhere in the repository. jibidi uses the `package.json` at the Git root. You don't need to add jibidi as a dependency.

## Before your first release

1. Install Git, GitHub CLI (`gh`), Node.js 22.14.0 or later and a current npm CLI with `npm stage` and `npm trust github --allow-stage-publish` (tested locally with npm 11.21.3). Sign in with `gh auth login` and `npm login`. Check your accounts with `gh auth status` and `npm whoami`.
2. Use a GitHub repository with `origin` pointing to it and `main` as the default branch. Enable GitHub Actions. You need permission to push commits and workflows, dispatch and rerun workflows, and create releases. Repository rules must let the workflow push version tags such as `v1.2.3`.
3. Use an npm account with 2FA and permission to create or maintain the package, configure trusted publishing and approve releases. No npm token or GitHub secret is needed. If `package.json` already specifies a repository, make sure it matches `origin`.
4. Check the package's `name`, `version`, and published files. The workflow installs dependencies and packs the package on Node.js 24. If the package needs a build, run it from `prepack` or `prepare`. To use a specific npm or pnpm version, set `packageManager` in `package.json`, for example `"packageManager": "npm@11.15.0"`. Without a pin, jibidi uses pnpm, even if you have a `package-lock.json`.
5. Start on `main` with a clean working tree that includes the latest `origin/main`. Run your tests before releasing. On the first release, jibidi commits `.github/workflows/publish.yml` if it's missing. It won't overwrite an existing workflow at that path. If the file already exists, check that it's jibidi's workflow before proceeding.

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

1. jibidi fills in missing repository metadata from `origin`, updates the version, commits it as `v<version>` and pushes the current branch. Review any prompts about including local commits before confirming.
2. **New package only:** jibidi asks to register the name using your npm login. It stages `0.0.0-bootstrap` from a temporary directory containing only a `package.json` with the name and version. npm creates a public `0.0.0-stage` placeholder. **Leave the bootstrap pending.** Your release is built and staged by GitHub Actions, not your machine.
3. If needed, jibidi asks to grant this repository's `publish.yml` permission to stage packages via [trusted publishing](https://docs.npmjs.com/trusted-publishers/). It doesn't request direct publishing permission.
4. jibidi checks for conflicting stages locally and dispatches GitHub Actions. The workflow packs the package, stages it with public access and provenance, saves the stage ID as a workflow artifact, then pushes the Git tag.
5. jibidi checks that the stage ID on npm matches the workflow artifact for the release commit. Complete the local npm 2FA prompt to publish the package.
6. **New package only:** once npm lists the published release, jibidi asks npm to reject only the recorded `0.0.0-bootstrap` stage. Complete the separate 2FA prompt for this cleanup.
7. jibidi creates the GitHub release.

## Resume an interrupted release

If the release version is already in `package.json`, run `npx jibidi current` rather than bumping again. For a prerelease, repeat the original tag, for example `npx jibidi current --tag beta`.

- **First release interrupted:** Run `npx jibidi current` from the same checkout. jibidi keeps the bootstrap ID in local Git configuration (`jibidi.bootstrap`) until cleanup succeeds. If npm hasn't listed the release yet, wait and retry. If the release is already published, jibidi can finish cleanup without uploading or approving it again. Never approve the bootstrap or reject it before the real release is published. If the bootstrap upload succeeded but the ID wasn't saved, inspect `npm stage list <package> --json` and `npm stage view <id>` and reject the verified bootstrap manually only after publication.
- **Workflow failed:** Read the failed step's log in GitHub Actions and resolve the cause. If staging succeeded but the tag push failed, jibidi can retry just the tag job after verifying the stage ID.
- **Approval interrupted:** Retry with `current` to resume a verified stage. If jibidi can't match the stage to the release commit, it stops without approving. Check the workflow artifact and `npm stage list <package> --json` before proceeding.
- **Stage rejected:** If the stage is gone and the version is unpublished, retry with `current` to stage it again.
- **Published on npm but missing the GitHub release:** Run `current` or specify the exact published version. jibidi uses the existing remote Git tag to finish the GitHub release. It won't republish the package or recreate a missing tag.
