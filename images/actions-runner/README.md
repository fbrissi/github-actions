# actions-runner image

Public runner image for [actions-runner-controller](https://github.com/actions/actions-runner-controller) (ARC)
scale sets: the official `ghcr.io/actions/actions-runner` plus the tools that jobs written for GitHub-hosted
`ubuntu-latest` runners usually expect. The official image only ships the runner, `git`, `curl`, and the Docker CLI,
so self-hosted jobs fail with errors such as `ruby: command not found` or `tar (child): xz: Cannot exec`.

```text
ghcr.io/fbrissi/actions-runner:<runner version>   # for example 2.338.2
ghcr.io/fbrissi/actions-runner:sha-<commit>
ghcr.io/fbrissi/actions-runner:latest
```

Pin the digest (`ghcr.io/fbrissi/actions-runner@sha256:...`) in the scale set values, so a new tag reaches the cluster
only through a reviewed change. The digest is in the summary of the **Actions Runner Image** run.

## Contents

| Tool | Version | Source |
| --- | --- | --- |
| Runner base | `RUNNER_VERSION` | `ghcr.io/actions/actions-runner` |
| Ruby, Python 3 (pip, venv), jq, xz, zip, unzip, build-essential, ShellCheck | Ubuntu 24.04 packages | `apt-get` |
| Node.js LTS and npm | `NODE_VERSION` | nodejs.org, SHA-256 checked |
| AWS CLI v2 | `AWS_CLI_VERSION` | awscli.amazonaws.com, SHA-256 checked |
| yq | `YQ_VERSION` | GitHub release, SHA-256 checked |
| GitHub CLI (`gh`) | `GH_VERSION` | GitHub release, SHA-256 checked |
| Kool | `KOOL_VERSION` | GitHub release, SHA-256 checked |
| Docker Compose plugin | `COMPOSE_VERSION` | GitHub release, SHA-256 checked |

The image is built for `linux/amd64` and `linux/arm64`. It keeps the base image's `runner` user and passwordless
`sudo`, so jobs can still install what is missing. Actions that install a tool only when it is missing (such as
[`setup-gh`](../../actions/setup-gh/README.md)) use the preinstalled one.

Tools whose version a workflow chooses (Terraform, Helm, kubectl, Java, Go, PHP, Flutter) and large optional ones
(Playwright browsers, ffmpeg) stay with their setup actions.

## Rules

- The image is public: install packages only. Never `COPY` or `ADD` files, and never pass secrets, tokens, or
  configuration as build arguments or environment variables. Jobs receive credentials at run time.
- Pin every downloaded tool to an exact version and its SHA-256 for both architectures (`tests/actions-runner-image.test.mjs`).

## Publishing

`.github/workflows/actions-runner-image.yml` builds the image on pull requests that change `images/actions-runner/`
(no push) and publishes it to GHCR on `main` and on **Run workflow**. To update a tool, change its version and both
checksums in the `Dockerfile`.
