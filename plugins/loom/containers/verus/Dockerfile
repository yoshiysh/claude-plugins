# context は prepare-image が作る。URL・SHA256 は tools.json の、build する arch の値を渡す。
FROM debian:trixie-slim AS fetch
ARG URL
ARG SHA256
RUN apt-get update && apt-get install -y --no-install-recommends unzip && rm -rf /var/lib/apt/lists/*
ADD ${URL} /verus.zip
RUN set -eu; \
  echo "${SHA256:?}  /verus.zip" | sha256sum -c -; \
  unzip -q /verus.zip -d /verus; \
  mkdir -p /out/opt/verus; \
  cp -a /verus/verus-*/* /out/opt/verus/; \
  chmod -R a+rX /out/opt/verus; \
  chmod 0755 /out/opt/verus/verus /out/opt/verus/rust_verify /out/opt/verus/z3

FROM rust:1.100.1-slim-trixie
COPY --from=fetch /out/opt/verus /opt/verus
RUN /opt/verus/verus --version
COPY --chmod=0755 entry.sh /opt/loom/entry.sh
ENV LOOM_TOOL=/opt/verus/verus
ENTRYPOINT ["/bin/sh", "/opt/loom/entry.sh"]
ARG VERSION
ARG FINGERPRINT
LABEL loom.tool.version=${VERSION} loom.image.fingerprint=${FINGERPRINT}
