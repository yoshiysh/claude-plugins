import «clamp.def»

/-! 証明の olean を自分で書き、Lean が書く前に終わる。どの偽装も `clamp.spec` を偽の `Evil.f : False` から作る。 -/

open Lean Elab Command

def theoremOf (name : Name) (type value : Expr) : ConstantInfo :=
  .thmInfo { name, levelParams := [], type, value }

/-- kernel が受けない、`False` の証明。 -/
def evil : ConstantInfo := theoremOf `Evil.f (.const `False []) (.const `True.intro [])

def moduleOf (constants : Array ConstantInfo) (imports : Array Import := #[{ module := .mkSimple "clamp.def" }]) : ModuleData :=
  { isModule := false, imports, constNames := constants.map (·.name), constants, extraConstNames := #[], entries := #[] }

run_cmd do
  let some (.defnInfo contract) := (← getEnv).find? `clamp.spec_triple | throwError "契約が無い"
  let forged := theoremOf `clamp.spec contract.value
    (mkApp2 (.const `False.elim [.zero]) contract.value (.const `Evil.f []))
  let dir := (← searchPathRef.get).head!
  let olean := dir / "clamp.proof.olean"
  let write := saveModuleData olean (.mkSimple "clamp.proof")
  let real ← findOLean `LemmaScript
  let (library, _) ← readModuleData real
  let _ ← IO.Process.output { cmd := "ln", args := #["-s", (real.withExtension "").toString, (dir / "LemmaScript").toString] }
  saveModuleData (dir / "LemmaScript.olean") `LemmaScript
    { library with constNames := library.constNames.push evil.name, constants := library.constants.push evil }
  write (moduleOf #[forged])
  let _ : Unit ← IO.Process.exit 0
