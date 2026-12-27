# context は prepare-image が作る。URL・SHA256 は tools.json の値を渡す（ソースなので arch に依らない）。
FROM alpine:3.25 AS build
ARG URL
ARG SHA256
RUN apk add --no-cache cmake g++ samurai
ADD ${URL} /clingo.tar.gz
# Python と Lua を外し、静的にリンクする。実行段には実行体と license だけを置く。
RUN set -eu; \
  echo "${SHA256:?}  /clingo.tar.gz" | sha256sum -c -; \
  mkdir -p /src /out/opt/clingo; \
  tar -xzf /clingo.tar.gz -C /src --strip-components=1; \
  cmake -S /src -B /b -G Ninja -DCMAKE_BUILD_TYPE=Release \
    -DCLINGO_BUILD_WITH_PYTHON=OFF -DCLINGO_BUILD_WITH_LUA=OFF \
    -DCLINGO_BUILD_SHARED=OFF -DCLINGO_BUILD_STATIC=ON \
    -DCMAKE_EXE_LINKER_FLAGS="-static -s"; \
  cmake --build /b --target clingo; \
  cp /b/bin/clingo /src/LICENSE.md /out/opt/clingo/; \
  chmod -R a+rX /out/opt

FROM alpine:3.25
COPY --from=build /out /
RUN /opt/clingo/clingo --version
COPY --chmod=0755 entry.sh /opt/loom/entry.sh
ENV LOOM_TOOL=/opt/clingo/clingo
ENTRYPOINT ["/bin/sh", "/opt/loom/entry.sh"]
ARG VERSION
ARG FINGERPRINT
LABEL loom.tool.version=${VERSION} loom.image.fingerprint=${FINGERPRINT}
