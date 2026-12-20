// tests/ の fixture が goal の status に置く「確定した時点の入力の指紋」（ledger の GOAL_STATUS の verified_inputs）。
// 指紋は実在するファイルから本物の goal と同じ snapshotFile で取る。偽の指紋だと loom の報告が引用元の変化を開示し、確かめたい性質と別の行が混ざる。
import { GOAL_INPUT_KEYS, snapshotFile } from '../../plugins/loom/skills/ledger/scripts/api.mjs'

// files は { <GOAL_INPUT_KEYS の欄>: path } を含む object（setupEnv の返り値をそのまま渡せる）。欄に無い入力は null。
export const verifiedInputs = (files) => Object.fromEntries(GOAL_INPUT_KEYS.map((k) => [k, typeof files[k] === 'string' ? { path: files[k], sha: snapshotFile(files[k]).sha } : null]))

// goal の status の確定の 2 欄（照合済み版と、確定した時点の指紋）。
export const verifiedGoal = (version, files) => ({ verified_goal_version: version, verified_inputs: verifiedInputs(files) })
