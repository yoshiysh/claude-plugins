#!/usr/bin/env bash
# 配布アーカイブだけを再利用する。展開した実行体は CI のキャッシュに含めない。
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
isabelle=$(sed -n '/^  "isabelle": {/,/^  }/p' "$here/../../../plugins/loom/containers/tools.json")
# 正本（1 行に 1 つの値）の <arch> の節（空なら全体）から <key> の値を読む。
pinned() {
  local value
  value=$(sed -n "/\"$1/,/}/s/.*\"$2\": \"\(.*\)\".*/\1/p" <<< "$isabelle")
  [[ -n $value ]] || { echo "tools.json: isabelle $1 $2 not found" >&2; return 1; }
  echo "$value"
}
version=$(pinned '' version)
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    url=$(pinned amd64 url)
    sha=$(pinned amd64 sha256) ;;
  Darwin-arm64)
    url=https://isabelle.in.tum.de/website-$version/dist/${version}_macos_arm.tar.gz
    sha=7244e596d44ee9fbb8b988ef2990474b3385fa4a7ec1343867b224a13b6ddc28 ;;
  *) echo 'Supported hosts: Linux x86_64 and macOS arm64' >&2; exit 1 ;;
esac
root=${ISABELLE_CACHE:-"$HOME/.cache/loom-isabelle"}
file=${url##*/}
archive=$root/downloads/$file
dest=$root/$sha
if [[ $1 == setup ]]; then
  mkdir -p "$root/downloads"
  tmp=$(mktemp -d "$root/tmp.XXXXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  verify() { (cd "$1" && printf '%s  %s\n' "$sha" "$file" | shasum -a 256 -c -); }
  if [[ ! -f $archive ]]; then
    curl -fLSs --retry 2 "$url" -o "$tmp/$file"
    if ! verify "$tmp"; then
      echo "Downloaded $file does not match the pinned SHA-256; not stored." >&2
      exit 1
    fi
    mv "$tmp/$file" "$archive"
  elif ! verify "$root/downloads"; then
    echo "Invalid archive. Remove $archive and retry make setup-isabelle." >&2
    exit 1
  fi
  if [[ ! -d $dest ]]; then
    mkdir "$tmp/install"
    tar -xzf "$archive" -C "$tmp/install"
    mv "$tmp/install" "$dest"
  fi
fi
bin=
for candidate in "$dest/$version/bin/isabelle" "$dest/$version.app/bin/isabelle" "$dest/$version.app/Contents/Resources/$version/bin/isabelle"; do
  if [[ -x $candidate ]]; then bin=$candidate; break; fi
done
if [[ -z $bin ]]; then
  echo 'Isabelle not found. Run make setup-isabelle first.' >&2
  exit 1
fi
if [[ $1 == bin ]]; then dirname "$bin"; exit 0; fi
actual=$("$bin" version)
echo "$actual"
[[ $actual == "$version" ]] || exit 1
if [[ $1 == setup ]]; then exit 0; fi
time "$bin" build -c -D "$here"

# 終了コードに加えて、偽の補題の証明箇所で失敗したことを確認する。
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
echo 'session Loom_Broken = HOL + theories Loom_Broken' > "$tmp/ROOT"
cat > "$tmp/Loom_Broken.thy" <<'THEORY'
theory Loom_Broken imports Main begin
lemma impossible: "Suc 0 = 0" by simp
end
THEORY
if time "$bin" build -c -D "$tmp" > "$tmp/build.log" 2>&1; then
  echo 'Unexpected success for false lemma' >&2
  exit 1
fi
cat "$tmp/build.log"
grep -Eq 'Failed to (apply initial proof method|finish proof)' "$tmp/build.log"
grep -Fq 'Loom_Broken.thy' "$tmp/build.log"
echo 'False lemma rejected'
