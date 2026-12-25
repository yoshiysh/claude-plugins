// 実行体 formal-method-core の探し方。goal の引用の照合と loom の証拠の照合が共有する。
import { accessSync, constants, statSync } from 'node:fs'
import path from 'node:path'

const CORE_NAME = 'formal-method-core'
const CORE_CRATE = path.resolve(import.meta.dirname, '..', '..', '..', 'crates', CORE_NAME)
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
