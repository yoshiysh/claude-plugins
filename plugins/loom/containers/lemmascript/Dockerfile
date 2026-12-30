# context は prepare-image が作る。URL・SHA256 は tools.json の、build する arch の値を渡す。
FROM node:24-trixie-slim AS fetch-ls
ARG URL
ARG SHA256
ADD ${URL} /lemmascript.tgz
RUN set -eu; \
  echo "${SHA256:?}  /lemmascript.tgz" | sha256sum -c -; \
  mkdir -p /opt/lemmascript; \
  tar -xzf /lemmascript.tgz -C /opt/lemmascript --strip-components=1 --no-same-owner; \
  rm /lemmascript.tgz; \
  cd /opt/lemmascript; \
  npm install --omit=dev --ignore-scripts --no-audit --no-fund; \
  chmod -R a+rX /opt/lemmascript; \
  chmod 0755 /opt/lemmascript/tools/dist/lsc.js

FROM debian:trixie-slim AS fetch-lean
ARG LEAN_URL
ARG LEAN_SHA256
RUN apt-get update && apt-get install -y --no-install-recommends zstd && rm -rf /var/lib/apt/lists/*
ADD ${LEAN_URL} /lean.tar.zst
RUN set -eu; \
  echo "${LEAN_SHA256:?}  /lean.tar.zst" | sha256sum -c -; \
  mkdir /opt/lean; \
  tar --zstd -xf /lean.tar.zst -C /opt/lean --strip-components=1 --no-same-owner; \
  rm /lean.tar.zst; \
  chmod -R a+rX /opt/lean

FROM node:24-trixie-slim
COPY --from=fetch-ls /opt/lemmascript /opt/lemmascript
COPY --from=fetch-lean /opt/lean /opt/lean
ENV PATH="/opt/lean/bin:${PATH}"
RUN cat <<'SH' > /opt/lemmascript/verify.sh
#!/bin/sh
set -eu
if [ "${1:-}" = "--version" ]; then
  node -e 'const p = require("/opt/lemmascript/package.json"); console.log("lemmascript " + p.version);'
  /opt/lean/bin/lean --version
  exit 0
fi
if [ "$#" -ne 3 ] || [ "$1" != "--check" ]; then
  echo "Usage: verify.sh --check <file.ts> <entry_symbol>" >&2
  exit 2
fi
# 出力の欄は adapter_lemmascript.rs の Report。対象の関数（$3）の定理と公理は調べないので、theorem は出さない。
TARGET="$2"
DEF_LEAN="$(dirname "$TARGET")/$(basename "$TARGET" .ts).def.lean"
unsupported() {
  node -e 'console.log(JSON.stringify({errors:0,unsupported_syntax:true,missing_library:false,has_sorry:false,error_message:process.argv[1]}))' "$1"
  exit 1
}
GEN_ERR=$(mktemp)
if ! node /opt/lemmascript/tools/dist/lsc.js gen --backend=lean "$TARGET" >/dev/null 2>"$GEN_ERR"; then
  unsupported "$(head -c 500 "$GEN_ERR")"
fi
# 生成された .def.lean は LemmaScript を import する。無いまま Lean に掛けると、証明の失敗と見分けられない。
if [ ! -f /opt/lean/lib/lean/LemmaScript.olean ]; then
  echo '{"errors":0,"unsupported_syntax":false,"missing_library":true,"has_sorry":false,"error_message":null}'
  exit 1
fi
if [ ! -f "$DEF_LEAN" ]; then
  unsupported "lsc gen did not emit $(basename "$DEF_LEAN")"
fi
LEAN_OUT=$(mktemp)
LEAN_CODE=0
/opt/lean/bin/lean --json "$DEF_LEAN" >"$LEAN_OUT" 2>&1 || LEAN_CODE=$?
node -e '
const fs = require("fs");
const lines = fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/).filter(Boolean);
let errors = 0, hasSorry = false, firstErr = null;
for (const l of lines) {
  try {
    const m = JSON.parse(l);
    if (m.severity === "error") { errors++; if (!firstErr) firstErr = m.data || "lean error"; }
    if (m.kind === "hasSorry" || (m.data && String(m.data).includes("sorry"))) hasSorry = true;
  } catch {}
}
console.log(JSON.stringify({errors,unsupported_syntax:false,missing_library:false,has_sorry:hasSorry,error_message:firstErr}));
' "$LEAN_OUT"
exit "$LEAN_CODE"
SH
RUN chmod 0755 /opt/lemmascript/verify.sh && /opt/lemmascript/verify.sh --version && node /opt/lemmascript/tools/dist/lsc.js version
COPY --chmod=0755 entry.sh /opt/loom/entry.sh
ENV LOOM_TOOL=/opt/lemmascript/verify.sh
ENTRYPOINT ["/bin/sh", "/opt/loom/entry.sh"]
ARG VERSION
ARG FINGERPRINT
LABEL loom.tool.version=${VERSION} loom.image.fingerprint=${FINGERPRINT}
