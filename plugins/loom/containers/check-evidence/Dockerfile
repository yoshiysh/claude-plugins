# context は prepare-image が作る。check-evidence/src は plugins/loom/lean のソース。
# fetch の段は lean の Dockerfile と同じ行にして、取得と展開の層を共有する。
FROM debian:trixie-slim AS fetch
ARG URL
ARG SHA256
RUN apt-get update && apt-get install -y --no-install-recommends zstd && rm -rf /var/lib/apt/lists/*
ADD ${URL} /lean.tar.zst
RUN set -eu; \
  echo "${SHA256:?}  /lean.tar.zst" | sha256sum -c -; \
  mkdir /opt/lean; \
  tar --zstd -xf /lean.tar.zst -C /opt/lean --strip-components=1 --no-same-owner; \
  rm /lean.tar.zst; \
  chmod -R a+rX /opt/lean

FROM fetch AS build
COPY check-evidence/src /src
# 照合の正しさの証明（Evidence.lean）も、ここで検査される。
RUN cd /src && PATH=/opt/lean/bin:$PATH lake build

FROM debian:trixie-slim
COPY --from=build /src/.lake/build/bin/check-evidence /opt/loom/check-evidence
COPY --chmod=0755 entry.sh /opt/loom/entry.sh
ENV LOOM_TOOL=/opt/loom/check-evidence
ENTRYPOINT ["/bin/sh", "/opt/loom/entry.sh"]
ARG VERSION
ARG FINGERPRINT
LABEL loom.tool.version=${VERSION} loom.image.fingerprint=${FINGERPRINT}
