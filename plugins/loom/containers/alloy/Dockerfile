# context は prepare-image が作る。URL・SHA256 は tools.json の値を渡す（jar は arch に依らない）。
FROM eclipse-temurin:21-jdk-alpine AS fetch
ARG URL
ARG SHA256
# jar は jdeps では読み切れない（java.base しか挙がらない）ので、manifest の Import-Package から選び、check と run が動くことを確かめたもの。
RUN jlink --add-modules java.base,java.desktop,java.logging,java.prefs,java.sql,java.xml,jdk.unsupported \
  --strip-debug --no-man-pages --no-header-files --compress zip-6 --output /opt/jre
ADD ${URL} /opt/alloy/alloy.jar
RUN echo "${SHA256:?}  /opt/alloy/alloy.jar" | sha256sum -c - && chmod -R a+rX /opt/alloy

FROM alpine:3.25
COPY --from=fetch /opt/jre /opt/java
COPY --from=fetch /opt/alloy /opt/alloy
RUN /opt/java/bin/java -version
COPY --chmod=0755 entry.sh /opt/loom/entry.sh
ENV LOOM_TOOL=/opt/java/bin/java
ENTRYPOINT ["/bin/sh", "/opt/loom/entry.sh"]
ARG VERSION
ARG FINGERPRINT
LABEL loom.tool.version=${VERSION} loom.image.fingerprint=${FINGERPRINT}
