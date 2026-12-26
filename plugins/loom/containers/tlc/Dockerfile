# context は prepare-image が作る。URL・SHA256 は tools.json の値を渡す（jar は arch に依らない）。
FROM eclipse-temurin:21-jdk-alpine AS fetch
ARG URL
ARG SHA256
# module は、tla2tools.jar に jdeps を掛けて挙がったもの。
RUN jlink --add-modules java.base,java.desktop,java.logging,java.management,java.naming,java.rmi,java.security.sasl,jdk.attach,jdk.jfr,jdk.unsupported \
  --strip-debug --no-man-pages --no-header-files --compress zip-6 --output /opt/jre
ADD ${URL} /opt/tla/tla2tools.jar
RUN echo "${SHA256:?}  /opt/tla/tla2tools.jar" | sha256sum -c - && chmod -R a+rX /opt/tla

FROM alpine:3.25
COPY --from=fetch /opt/jre /opt/java
COPY --from=fetch /opt/tla /opt/tla
RUN /opt/java/bin/java -version
COPY --chmod=0755 entry.sh /opt/loom/entry.sh
ENV LOOM_TOOL=/opt/java/bin/java
ENTRYPOINT ["/bin/sh", "/opt/loom/entry.sh"]
ARG VERSION
ARG FINGERPRINT
LABEL loom.tool.version=${VERSION} loom.image.fingerprint=${FINGERPRINT}
