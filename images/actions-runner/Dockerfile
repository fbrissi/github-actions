# Self-hosted runner image for actions-runner-controller (ARC) scale sets: the official runner image plus the tools
# GitHub-hosted `ubuntu-latest` jobs usually expect. Public image: install packages only, never copy files or pass
# secrets, tokens, or configuration into the build.
ARG RUNNER_VERSION=2.339.1
FROM ghcr.io/actions/actions-runner:${RUNNER_VERSION}

ARG TARGETARCH
ARG NODE_VERSION=26.15.1
ARG NODE_SHA256_AMD64=382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae
ARG NODE_SHA256_ARM64=47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420
ARG AWS_CLI_VERSION=2.44.2
ARG AWS_CLI_SHA256_AMD64=42d4fca8d3bbab5de734bab00318ddda03d61a7f7dac6dfda7b683b704c1001d
ARG AWS_CLI_SHA256_ARM64=cdd0573ef9b806a0509739f8bf4a500c6b754bfcebe72e3fe96c504e4634d56e
ARG YQ_VERSION=4.55.1
ARG YQ_SHA256_AMD64=6e92be74575f4a03255b0aff9f7fcba37071a26c955387d4f62ca21ed4e190e9
ARG YQ_SHA256_ARM64=69d0349df0e6b6bcedc7261d4672c09169505fbbbce277e4a20dcec8ee7580e9
ARG GH_VERSION=2.108.0
ARG GH_SHA256_AMD64=09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e
ARG GH_SHA256_ARM64=46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02
ARG KOOL_VERSION=3.11.0
ARG KOOL_SHA256_AMD64=2d0d884616d4ef89d0674c63db59dd2f932973ce9b89327104dfb654cb4a6441
ARG KOOL_SHA256_ARM64=168500917370c91452d66651fd81d226cfe05567fd8bb76423907d14190a407c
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
