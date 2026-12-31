import Lean.Replay

/-! 証明の olean を、利用者の Lean のコードを実行せずに検査する。
使い方: `lean --run Check.lean <探索パス> <stem> <entry_symbol> <proof.olean>`。
探索パスは、image のライブラリと、検査する側で作り直した types・def の置き場だけにする。
結果の JSON（形は verify.sh）を標準出力に書く。 -/

open Lean

/-- 検査で決まった、成功でない結果。 -/
structure Verdict where
  result : String
  detail : String

abbrev Check := ExceptT Verdict IO

def refuse {α : Type} (result detail : String) : Check α := throw { result, detail }

/-- `act` の例外を、`result` の結果に直す。 -/
def attempt {α : Type} (result what : String) (act : IO α) : Check α := do
  match ← act.toBaseIO with
  | .ok value => return value
  | .error e => refuse result s!"{what}: {e}"

/-- 区切りや `..` を含む名前は、探索パスの外のファイルを指せるので、区切りの文字と `.` 始まりを受けない。 -/
def isPlainModule : Name → Bool
  | .anonymous => true
  | .str parent s => isPlainModule parent && (s.front.isAlphanum || s.front == '_') &&
      s.all fun c => c.isAlphanum || c == '_' || c == '.' || c == '-'
  | .num .. => false

/-- olean が 1 つの読み方しか持たないことを確かめて、定数の表にする。 -/
def readConstants (mod : ModuleData) : Check (Std.HashMap Name ConstantInfo) := do
  if mod.isModule then refuse "invalid_target" "証明ファイルに module の見出しは使えない"
  if mod.constNames != mod.constants.map (·.name) then
    refuse "invalid_target" "証明の olean の名前の表が、定数と一致しない"
  let constants := Std.HashMap.ofList (mod.constants.map fun c => (c.name, c)).toList
  if constants.size != mod.constants.size then
    refuse "invalid_target" "証明の olean に同じ名前の定数が 2 つある"
  return constants

/-- 契約の命題に入らない義務を、`lsc` は `assertGadget` に残す。 -/
def checkNoGadget (env : Environment) (generated : Name → Bool) : Check Unit := do
  let gadget := `assertGadget
  unless env.contains gadget do refuse "no_evidence" s!"ライブラリに {gadget} が無い"
  for name in env.header.moduleNames, mod in env.header.moduleData do
    if generated name then
      for c in mod.constants do
        if c.getUsedConstantsAsSet.contains gadget then
          refuse "unsupported_syntax" s!"{c.name} に、契約の命題に入らない義務がある（呼び出しの引数が nat でないなど）"

/-- `root` が依存する全ての公理。 -/
def axiomsOf (env : Kernel.Environment) (root : Name) : Check (Array Name) := do
  let mut seen : NameSet := {}
  let mut todo := #[root]
  let mut axioms := #[]
  while h : 0 < todo.size do
    let name := todo.back
    todo := todo.pop
    if seen.contains name then continue
    seen := seen.insert name
    let some c := env.find? name | refuse "proof_failed" s!"証明が使う {name} が無い"
    if c matches .axiomInfo _ then axioms := axioms.push name
    todo := todo ++ c.getUsedConstantsAsSet.toArray
  return axioms.qsort Name.lt

/-- `method_contract%` と同じく、契約の引数を全称量化に直す。 -/
def contractOf : Expr → Expr
  | .lam name type body info => .forallE name type (contractOf body) info
  | body => body

def check (stem entry : String) (proof : System.FilePath) : Check Json := do
  let (mod, _) ← attempt "proof_failed" "証明の olean を読めない" (readModuleData proof)
  let constants ← readConstants mod
  for i in mod.imports do
    unless isPlainModule i.module do refuse "invalid_target" s!"受けない import の名前: {i.module}"
  let defModule := Name.mkSimple s!"{stem}.def"
  let typesModule := Name.mkSimple s!"{stem}.types"
  let imports := #[{ module := defModule }] ++ mod.imports.map fun i => { module := i.module }
  let env ← attempt "invalid_target" "import に失敗した" (importModules imports {} (loadExts := false))
  checkNoGadget env fun m => m == defModule || m == typesModule
  let proved ← attempt "proof_failed" "kernel が証明を受けない" (env.toKernelEnv.replay constants)
  -- ここから先は、kernel が受けた環境だけを読む
  let target := (entry.splitOn ".").foldl Name.mkStr .anonymous
  let tripleName := target ++ `spec_triple
  let fromDef := (env.getModuleIdxFor? tripleName).map (env.header.moduleNames[·]!) == some defModule
  let some contract := if fromDef then (proved.find? tripleName).bind (·.value?) else none
    | refuse "invalid_target" s!"{entry} の契約が、生成した Lean に無い"
  let theoremName := target ++ `spec
  let some (.thmInfo proof) := proved.find? theoremName
    | refuse "theorem_missing" s!"定理 {theoremName} が無い（prove_correct {entry} を書く）"
  let statement := contractOf contract
  unless proof.type == statement && proof.levelParams.isEmpty do
    refuse "statement_mismatch" s!"{theoremName} の命題が、{entry} の契約と違う"
  let axioms ← axiomsOf proved theoremName
  return Json.mkObj [("name", toJson theoremName.toString), ("statement", toJson (toString statement)),
    ("axioms", toJson (axioms.map (·.toString)))]

def main (args : List String) : IO UInt32 := do
  let [path, stem, entry, proof] := args | throw <| IO.userError "引数は 4 つ"
  searchPathRef.set (System.SearchPath.parse path)
  let (result, detail, found) ← match ← (check stem entry proof).run with
    | .ok found => pure ("checked", Json.null, found)
    | .error { result, detail } => pure (result, toJson detail, Json.null)
  IO.println (Json.mkObj [("result", result), ("detail", detail), ("theorem", found)]).compress
  return if result == "checked" then 0 else 1
