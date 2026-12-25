# context は plugins/loom/containers。VERSION・URL・SHA256 は tools.json の、build する arch の値を渡す。
FROM debian:trixie-slim AS trim
ARG VERSION
ARG URL
ARG SHA256
ADD ${URL} /isabelle.tar.gz
# 証明の build に要らない component だけを外す。証明器は、外すと正しい証明が失敗しうるので残す。
RUN set -eu; \
  echo "${SHA256:?}  /isabelle.tar.gz" | sha256sum -c -; \
  drop='vscodium vscode_extension stack mlton naproche pdfjs solr opam elm find_facts_web bib2xhtml foiltex easychair eptcs lipics llncs prismjs'; \
  set --; for c in $drop; do set -- "$@" --exclude="${VERSION:?}/contrib/$c-*"; done; \
  mkdir /opt/isabelle; \
  tar -xzf /isabelle.tar.gz -C /opt/isabelle --strip-components=1 --no-same-owner "$@" \
    --exclude="$VERSION/doc" --exclude='*/jmods' --exclude='*/src.zip' "$VERSION"; \
  cd /opt/isabelle; for c in $drop; do sed -i "\#contrib/$c-#d" etc/components; done; \
  chmod -R a+rX .

FROM debian:trixie-slim
# libfontconfig1 が無いと、isabelle build が Fontconfig head is null で失敗する。
RUN apt-get update && apt-get install -y --no-install-recommends libfontconfig1 && rm -rf /var/lib/apt/lists/*
COPY --from=trim /opt/isabelle /opt/isabelle
COPY --chmod=0755 entry.sh /opt/loom/entry.sh
ENV LOOM_TOOL=/opt/isabelle/bin/isabelle
ENTRYPOINT ["/bin/sh", "/opt/loom/entry.sh"]
ARG VERSION
ARG FINGERPRINT
LABEL loom.tool.version=${VERSION} loom.image.fingerprint=${FINGERPRINT}
