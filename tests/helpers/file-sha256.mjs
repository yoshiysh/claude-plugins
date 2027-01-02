// ファイルの中身の SHA-256（16 進 64 桁）。loom の記録・報告が持つ sha256 の期待値を、検査対象の実装を使わずに作る。
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const sha256 = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
