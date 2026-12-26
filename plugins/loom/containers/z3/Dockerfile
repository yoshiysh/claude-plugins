# context は prepare-image が作る。URL・SHA256 は tools.json の、build する arch の値を渡す。
FROM debian:trixie-slim AS fetch
ARG URL
ARG SHA256
RUN apt-get update && apt-get install -y --no-install-recommends unzip libstdc++6 && rm -rf /var/lib/apt/lists/*
ADD ${URL} /z3.zip
# 公式の実行体は glibc 向けなので、要る共有ライブラリも同じパスに写す。
RUN set -eu; \
  echo "${SHA256:?}  /z3.zip" | sha256sum -c -; \
  unzip -q /z3.zip -d /z3; \
  mkdir -p /out/opt/z3; \
  cp /z3/*/bin/z3 /out/opt/z3/z3; \
  chmod 0755 /out/opt/z3/z3; \
  ldd /out/opt/z3/z3 | grep -o '/[^ ]*' | xargs cp -L --parents -t /out

FROM alpine:3.25
COPY --from=fetch /out /
RUN /opt/z3/z3 -version
COPY --chmod=0755 entry.sh /opt/loom/entry.sh
ENV LOOM_TOOL=/opt/z3/z3
ENTRYPOINT ["/bin/sh", "/opt/loom/entry.sh"]
ARG VERSION
ARG FINGERPRINT
LABEL loom.tool.version=${VERSION} loom.image.fingerprint=${FINGERPRINT}
