# context は prepare-image が作る。URL・SHA256 は tools.json の、build する arch の値を渡す。
# fetch の段は check-evidence の Dockerfile と同じ行にして、取得と展開の層を共有する。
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

FROM fetch AS trim
# .ir・.sig・.olean.server・.olean.private は、証明の確認に要るので残す。
RUN set -eu; \
  cd /opt/lean; \
  find . \( -name '*.a' -o -name '*.ilean' \) -delete; \
  rm -rf bin/clang* bin/ld.lld bin/llvm* bin/leantar lib/clang lib/libclang* lib/libLLVM* include src

FROM debian:trixie-slim
COPY --from=trim /opt/lean /opt/lean
COPY --chmod=0755 entry.sh /opt/loom/entry.sh
ENV LOOM_TOOL=/opt/lean/bin/lean
ENTRYPOINT ["/bin/sh", "/opt/loom/entry.sh"]
ARG VERSION
ARG FINGERPRINT
LABEL loom.tool.version=${VERSION} loom.image.fingerprint=${FINGERPRINT}
