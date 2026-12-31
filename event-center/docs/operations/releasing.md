# Releasing Event Center

Event Center uses [Release Please](https://github.com/googleapis/release-please) to derive versions, changelogs, tags, and GitHub Releases from Conventional Commits. A merged Release PR creates one GitHub Release and publishes its container image.

## Version sources

`event-center/version.txt` is the canonical Event Center version. Release Please also updates the `version` field in these files during a Release PR:

- `event-center/sdk/typescript/package.json`
- `event-center/adapters/pi-roam/package.json`
- `event-center/adapters/pi-roam/plugin.json`

After merging a Release PR in a checkout that runs the linked Pi Roam plugin, run `bun install` in `event-center/adapters` to synchronize the workspace version in `bun.lock`, then run `pi-roam apply`. The Docker build does not depend on the Bun lockfile.

The published image build and `mise run build` stamp `version.txt` into the Go binary with `-ldflags "-X github.com/czllo/event-center/server/internal/buildinfo.Version=<version>"`. `mise run dev` does not stamp a version. `GET /healthz` and `GET /readyz` return the running value in the `version` field, and the Web Admin sidebar displays it. An unstamped binary, including local dev, reports `dev`.

`event-center/api/openapi.yaml` keeps its own API contract version. Go dependencies in `go.mod` and `go.sum` are not application versions. The root `release-please-config.json` and `.release-please-manifest.json` scope releases to the `event-center/` path. The manifest starts at `0.1.0`, matching the existing version files.

## Release flow

1. Merge changes to `main` with Conventional Commit subjects, for example `feat(event-center): ...` or `fix(event-center): ...`. Commits outside `event-center/` do not bump this package.
2. The `Event Center release` workflow runs `.github/workflows/event-center-release.yml`. Release Please opens or updates a Release PR with the next `version.txt`, package versions, and `event-center/CHANGELOG.md` entry.
3. Review and merge the Release PR. The resulting push to `main` runs the workflow again; Release Please creates the GitHub Release and tag `event-center-vX.Y.Z`.
4. In the same workflow run, the `publish-image` job checks out that tag and pushes the image to GitHub Container Registry (GHCR). It runs only when Release Please reports a release for `event-center`.

The workflow uses the repository-scoped `GITHUB_TOKEN`. No personal access token is needed for the release and image push to run in the same workflow. Events created with `GITHUB_TOKEN` do not trigger separate workflows; if checks must run automatically on Release PRs, use a GitHub App or PAT separately.

## Published image

The package is `ghcr.io/<owner>/event-center`, for example `ghcr.io/pzyyll/event-center` for this repository. Podman and Docker use the same registry.

| Tag | Example | Meaning |
| --- | --- | --- |
| Full version | `0.2.0` | Exact released version |
| Major and minor | `0.2` | Latest patch in that minor series |
| `latest` | `latest` | Most recently published release |

Images are built from `event-center/server/Dockerfile` for `linux/amd64` and `linux/arm64` with BuildKit. OCI labels include title, description, source revision, and release version. Existing development builds remain available with `docker compose -f deploy/compose.yaml up -d --build`; production hosts can pull the versioned image instead.

```bash
docker pull ghcr.io/pzyyll/event-center:0.2.0
```

Use your GitHub owner in place of `pzyyll` when publishing from a fork. New GHCR packages use the visibility chosen for the package. If the package is private, sign in first with a token that has `read:packages` permission:

```bash
echo "$GH_TOKEN" | docker login ghcr.io -u YOUR_GITHUB_USER --password-stdin
```

## Repository setup

- In **Settings → Actions → General**, allow GitHub Actions to create pull requests; `contents: write`, `pull-requests: write`, and `issues: write` are granted only to the release job.
- The image job uses `packages: write` to push to GHCR. If an organization policy restricts package creation, allow this repository to publish packages.
- No registry password is stored in repository secrets. Pushes use the built-in `GITHUB_TOKEN` on `main`; pull requests from forks cannot run the publishing job because it is conditional on a Release Please release output.
- Do not create the version bump or tag by hand. To recover after a failed push, re-run the failed job from the workflow run that created the release; it still has the release tag and version outputs. `workflow_dispatch` runs Release Please again and only publishes if that run creates a new release.

## Local checks

The workflow is versioned with the repository. Before changing it, check YAML/expression syntax and inspect the Release Please manifest and configuration. The release is created only after the workflow is on the default branch with these files included.
