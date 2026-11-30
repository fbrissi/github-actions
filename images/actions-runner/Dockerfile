# Self-hosted runner image for actions-runner-controller (ARC) scale sets: the official runner image plus the tools
# GitHub-hosted `ubuntu-latest` jobs usually expect. Public image: install packages only, never copy files or pass
# secrets, tokens, or configuration into the build.
ARG RUNNER_VERSION=2.338.2
FROM ghcr.io/actions/actions-runner:${RUNNER_VERSION}

ARG TARGETARCH
ARG NODE_VERSION=26.13.1
ARG NODE_SHA256_AMD64=5c063e46bab0fbc1c17cc445d7ff129cbdcd0471be6ed83b6ab864f8143bc864
ARG NODE_SHA256_ARM64=89e1853138db51e8b82d3e98ba9c0d3f2956a28e5e55ea1b7e12d25aae92d5dd
ARG AWS_CLI_VERSION=2.42.7
ARG AWS_CLI_SHA256_AMD64=cee18910517b04198a454cc23c52c17181974f90f22a04b02b7d01d7935227ec
ARG AWS_CLI_SHA256_ARM64=6258377c4517a9c8faee3df3402f3b7573288576be32676cebf84faa6720dc73
ARG YQ_VERSION=4.54.3
ARG YQ_SHA256_AMD64=129534601871538efe0ba4c5e62a34fb1d5f469bcb975c4fddeb467d82974973
ARG YQ_SHA256_ARM64=89f69310b61b68d1245065a1241d1fc843f7a36cd6103ffd77ad987613bd1b67
ARG GH_VERSION=2.106.0
ARG GH_SHA256_AMD64=a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033
ARG GH_SHA256_ARM64=5e8a0c51e1a8345f36bd0b8bb88604b6a5388df16f3ab3e3b9b6d794fa223a67
ARG KOOL_VERSION=3.9.0
ARG KOOL_SHA256_AMD64=b255a08f761e97406a1d958677050eed1765976bbae6dad905f4c33e1791c1bb
ARG KOOL_SHA256_ARM64=5f34a9bedbf7248fc9d49c588ba1ecbe731d74e96090b5dd1ccccf58670eb1a9
ARG COMPOSE_VERSION=5.8.1
ARG COMPOSE_SHA256_AMD64=cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359
ARG COMPOSE_SHA256_ARM64=e169103deb35aa6633a78eca0a2a0658275d573dd689a33c839c71badfa00cce

USER root
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    build-essential \
    ca-certificates \
    curl \
    git \
    jq \
    python3 \
    python3-pip \
    python3-venv \
    ruby \
    ruby-dev \
    shellcheck \
    unzip \
    xz-utils \
    zip \
  && rm -rf /var/lib/apt/lists/*

RUN case "$TARGETARCH" in \
      amd64) node_arch=x64; node_sha="$NODE_SHA256_AMD64"; aws_arch=x86_64; aws_sha="$AWS_CLI_SHA256_AMD64"; yq_sha="$YQ_SHA256_AMD64"; gh_sha="$GH_SHA256_AMD64"; kool_sha="$KOOL_SHA256_AMD64"; compose_sha="$COMPOSE_SHA256_AMD64" ;; \
      arm64) node_arch=arm64; node_sha="$NODE_SHA256_ARM64"; aws_arch=aarch64; aws_sha="$AWS_CLI_SHA256_ARM64"; yq_sha="$YQ_SHA256_ARM64"; gh_sha="$GH_SHA256_ARM64"; kool_sha="$KOOL_SHA256_ARM64"; compose_sha="$COMPOSE_SHA256_ARM64" ;; \
      *) echo "Unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
  && tmp="$(mktemp -d)" \
  && curl -fsSL -o "$tmp/node.tar.xz" "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz" \
  && echo "$node_sha  $tmp/node.tar.xz" | sha256sum -c - \
  && tar -xJf "$tmp/node.tar.xz" -C /usr/local --strip-components=1 --no-same-owner \
  && curl -fsSL -o "$tmp/awscli.zip" "https://awscli.amazonaws.com/awscli-exe-linux-${aws_arch}-${AWS_CLI_VERSION}.zip" \
  && echo "$aws_sha  $tmp/awscli.zip" | sha256sum -c - \
  && unzip -q "$tmp/awscli.zip" -d "$tmp" \
  && "$tmp/aws/install" \
  && curl -fsSL -o /usr/local/bin/yq "https://github.com/mikefarah/yq/releases/download/v${YQ_VERSION}/yq_linux_${TARGETARCH}" \
  && echo "$yq_sha  /usr/local/bin/yq" | sha256sum -c - \
  && chmod 0755 /usr/local/bin/yq \
  && curl -fsSL -o "$tmp/gh.tar.gz" "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${TARGETARCH}.tar.gz" \
  && echo "$gh_sha  $tmp/gh.tar.gz" | sha256sum -c - \
  && tar -xzf "$tmp/gh.tar.gz" -C "$tmp" \
  && install -m 0755 "$tmp/gh_${GH_VERSION}_linux_${TARGETARCH}/bin/gh" /usr/local/bin/gh \
  && curl -fsSL -o /usr/local/bin/kool "https://github.com/kool-dev/kool/releases/download/${KOOL_VERSION}/kool-linux-${TARGETARCH}" \
  && echo "$kool_sha  /usr/local/bin/kool" | sha256sum -c - \
  && chmod 0755 /usr/local/bin/kool \
  && mkdir -p /usr/local/lib/docker/cli-plugins \
  && curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-compose "https://github.com/docker/compose/releases/download/v${COMPOSE_VERSION}/docker-compose-linux-${aws_arch}" \
  && echo "$compose_sha  /usr/local/lib/docker/cli-plugins/docker-compose" | sha256sum -c - \
  && chmod 0755 /usr/local/lib/docker/cli-plugins/docker-compose \
  && rm -rf "$tmp" \
  && node --version && npm --version && aws --version && yq --version && gh --version && kool --version \
  && docker compose version \
  && ruby --version && python3 --version && jq --version && shellcheck --version

USER runner
