# context は prepare-image が作る。lemmascript/src はこの Dockerfile の隣のファイル。
# URL・SHA256・LEAN_* は tools.json の、build する arch の値、*_COMMIT は同じ項の library の値を渡す。
FROM debian:trixie-slim AS lean
ARG LEAN_URL
ARG LEAN_SHA256
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git zstd && rm -rf /var/lib/apt/lists/*
ADD ${LEAN_URL} /lean.tar.zst
RUN set -eu; \
  echo "${LEAN_SHA256:?}  /lean.tar.zst" | sha256sum -c -; \
  mkdir /opt/lean; \
  tar --zstd -xf /lean.tar.zst -C /opt/lean --strip-components=1 --no-same-owner; \
  rm /lean.tar.zst; \
  chmod -R a+rX /opt/lean

FROM lean AS source
ARG LEMMASCRIPT_COMMIT
ARG VELVET_COMMIT
COPY --chmod=0755 <<'SH' /usr/local/bin/fetch-commit
#!/bin/sh
# fetch-commit <url> <commit> <置き場所>
set -eu
git init -q "$3"
git -C "$3" fetch -q --depth 1 "$1" "$2"
git -C "$3" checkout -q --detach FETCH_HEAD
# lake は、manifest の url と origin が同じ checkout を、取り直さずに使う
git -C "$3" remote add origin "$1"
SH
RUN set -eu; \
  mkdir /build; \
  fetch-commit https://github.com/midspiral/LemmaScript "${LEMMASCRIPT_COMMIT:?}" /build/LemmaScript; \
  fetch-commit https://github.com/namin/velvet "${VELVET_COMMIT:?}" /build/velvet

# Mathlib などの commit は LemmaScript の lake-manifest.json が固定する。
FROM node:26-trixie-slim AS packages
COPY --from=source /build/LemmaScript/lake-manifest.json /
RUN node -p 'require("/lake-manifest.json").packages.filter(p => p.type === "git").map(p => [p.url, p.rev, p.name].join(" ")).join("\n")' >/packages

FROM source AS library
COPY --from=packages /packages /build/packages
# lake は、既定では Reservoir にビルド済みの成果物を探しに行く。中身を照らせないので、全て source から作る。
RUN <<'SH'
set -eu
export PATH="/opt/lean/bin:$PATH"
cd /build/LemmaScript
while read -r url rev name; do fetch-commit "$url" "$rev" ".lake/packages/$name"; done </build/packages
lake --no-cache build LemmaScript LemmaScript.JSString LemmaScript.Nullish
# 証明を読む・作るのに要るものだけを、1 つの探索パスに集める
mkdir /library
for built in . ../velvet .lake/packages/*; do
  [ -d "$built/.lake/build/lib/lean" ] || continue
  (cd "$built/.lake/build/lib/lean" &&
    find . \( -name '*.olean' -o -name '*.olean.server' -o -name '*.olean.private' -o -name '*.ir' -o -name '*.ir.sig' \) -print0 |
    tar --null -T - -cf -) | tar -xf - -C /library
done
SH

FROM lean AS trim
RUN set -eu; \
  cd /opt/lean; \
  find . \( -name '*.a' -o -name '*.ilean' \) -delete; \
  find bin -type f ! -name lean ! -name cadical -delete; \
  rm -rf lib/clang lib/libclang* lib/libLLVM* include src

FROM node:26-trixie-slim AS lsc
ARG URL
ARG SHA256
ADD ${URL} /lemmascript.tgz
COPY --from=library /build/LemmaScript/package-lock.json /
RUN set -eu; \
  echo "${SHA256:?}  /lemmascript.tgz" | sha256sum -c -; \
  mkdir /opt/lemmascript; \
  tar -xzf /lemmascript.tgz -C /opt/lemmascript --strip-components=1 --no-same-owner; \
  mv /package-lock.json /opt/lemmascript/; \
  cd /opt/lemmascript; \
  npm ci --omit=dev --ignore-scripts --no-audit --no-fund; \
  chmod -R a+rX /opt/lemmascript

FROM node:26-trixie-slim
COPY --from=trim /opt/lean /opt/lean
COPY --from=lsc /opt/lemmascript /opt/lemmascript
COPY --from=library /library /opt/lemmascript/library
COPY --chmod=0755 lemmascript/src/verify.sh /opt/lemmascript/verify.sh
COPY --chmod=0644 lemmascript/src/Check.lean lemmascript/src/subset.mjs /opt/lemmascript/
ENV PATH="/opt/lean/bin:${PATH}"
# 小さい例を証明して検査し、足りない部品のある image を作らない。
RUN --mount=type=tmpfs,target=/example <<'SH'
set -eu
mkdir /example/elaborate /example/check
cat >/example/elaborate/clamp.ts <<'TS'
export function clamp(x: number, lo: number, hi: number): number {
  //@ requires lo <= hi
  //@ ensures \result >= lo && \result <= hi
  return Math.max(lo, Math.min(x, hi));
}
TS
cat >/example/elaborate/clamp.proof.lean <<'LEAN'
import «clamp.def»

set_option velvet.semantics.termination "total"

prove_correct clamp by
  velvet_vcgen [clamp] with finish [Pure.clamp]
LEAN
/opt/lemmascript/verify.sh --elaborate /example/elaborate/clamp.ts
cp /example/elaborate/clamp.ts /example/elaborate/clamp.proof.olean /example/check/
/opt/lemmascript/verify.sh --check /example/check/clamp.ts clamp
SH
COPY --chmod=0755 entry.sh /opt/loom/entry.sh
ENV LOOM_TOOL=/opt/lemmascript/verify.sh
ENTRYPOINT ["/bin/sh", "/opt/loom/entry.sh"]
ARG VERSION
ARG FINGERPRINT
LABEL loom.tool.version=${VERSION} loom.image.fingerprint=${FINGERPRINT}
