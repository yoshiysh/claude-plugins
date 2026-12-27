// 実行体 formal-method-core および同梱 Rust crate（audit-graph / prd-graph 等）の探し方とビルド規則。
// goal・loom・audit・draft が共有する正本。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const CRATES_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', 'crates')
const CORE_NAME = 'formal-method-core'
const CORE_CRATE = path.join(CRATES_ROOT, CORE_NAME)
export const CORE_INSTALL = `cargo install --locked --path ${CORE_CRATE}`

const executable = (p) => { try { accessSync(p, constants.X_OK); return statSync(p).isFile() } catch { return false } }

// fm-run と同じ順（環境変数 → PATH）で探し、最後に checkout の crate の build を使う。
export function resolveCoreBin() {
  const env = process.env.FORMAL_METHOD_CORE_BIN
  if (env) {
    if (executable(env)) return env
    throw new Error(`${CORE_NAME} が無い: FORMAL_METHOD_CORE_BIN の ${env} が実行できるファイルでない。値を直すか外す（導入は ${CORE_INSTALL}）`)
  }
  const built = path.join(CORE_CRATE, 'target', 'release', CORE_NAME)
  const onPath = (process.env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, CORE_NAME))
  const found = [...onPath, built].find(executable)
  if (!found) throw new Error(`${CORE_NAME} が無い: FORMAL_METHOD_CORE_BIN（未設定）・PATH・${built} を探した。${CORE_INSTALL} で導入する`)
  return found
}

function latestMtimeMs(p) {
  const st = statSync(p)
  if (!st.isDirectory()) return st.mtimeMs
  let latest = st.mtimeMs
  for (const entry of readdirSync(p, { withFileTypes: true })) {
    const child = latestMtimeMs(path.join(p, entry.name))
    if (child > latest) latest = child
  }
  return latest
}

function parseBuiltExecutable(stdout, crateName) {
  let found = null
  for (const line of String(stdout || '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let msg
    try { msg = JSON.parse(trimmed) } catch { continue }
    if (msg.reason === 'compiler-artifact' && msg.target?.name === crateName && typeof msg.executable === 'string' && msg.executable) {
      found = msg.executable
    }
  }
  return found
}

// spawnSync の結果が失敗なら理由（error / stderr / signal / exit code）をまとめて投げる。
export function assertProcessOk(label, r) {
  if (!r.error && r.status === 0) return
  const reasons = [r.error?.message, r.stderr?.trim(), r.signal].filter(Boolean)
  const hint = r.error?.code === 'ENOENT' ? '（Rust の toolchain を入れてから再実行してください: https://rustup.rs）' : ''
  throw new Error(`${label}: ${reasons.join(': ') || `exit ${r.status}`}${hint}`)
}

// crate の build 出力先。CARGO_TARGET_DIR が指定されていれば Node の cwd 基準で絶対化し、
// checkout ごとの実パスハッシュを挟んで複数 worktree / install 済み写し間の衝突を防ぐ。
export function crateTargetDir(crateName) {
  const crateDir = path.join(CRATES_ROOT, crateName)
  const rawTarget = process.env.CARGO_TARGET_DIR
  if (!rawTarget) return path.join(crateDir, 'target')
  const key = createHash('sha256').update(realpathSync(crateDir)).digest('hex').slice(0, 12)
  return path.join(path.resolve(rawTarget), `${crateName}-${key}`)
}

// crates/<crateName> の release バイナリを返す。
// 無いか Cargo.toml / Cargo.lock / src より古ければ cargo build --release --locked で作り直す。
// --target-dir と --message-format=json を使い、build.target-dir / build.target 設定環境でも実出力先を辿る。
export function resolveCrateBin(crateName) {
  const crateDir = path.join(CRATES_ROOT, crateName)
  const targetDir = crateTargetDir(crateName)
  const binName = process.platform === 'win32' ? `${crateName}.exe` : crateName
  const metaPath = path.join(targetDir, `.${crateName}-bin-path`)
  const defaultBin = path.join(targetDir, 'release', binName)
  const cachedBin = existsSync(metaPath) ? readFileSync(metaPath, 'utf8').trim() : ''
  const candidateBin = cachedBin || defaultBin
  const srcMtime = Math.max(
    latestMtimeMs(path.join(crateDir, 'Cargo.toml')),
    latestMtimeMs(path.join(crateDir, 'Cargo.lock')),
    latestMtimeMs(path.join(crateDir, 'src')),
  )
  if (candidateBin && existsSync(candidateBin) && statSync(candidateBin).mtimeMs >= srcMtime) {
    return candidateBin
  }
  const b = spawnSync('cargo', ['build', '--release', '--locked', '--target-dir', targetDir, '--message-format=json'], {
    cwd: crateDir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  })
  assertProcessOk(crateName, b)
  const builtBin = parseBuiltExecutable(b.stdout, crateName) || defaultBin
  try {
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(metaPath, `${builtBin}\n`, 'utf8')
  } catch { /* 読み取り専用環境ではキャッシュ記録を省き実行体だけを返す */ }
  return builtBin
}
