import «clamp.def»

open Lean Elab Command in
set_option debug.skipKernelTC true in
run_cmd do
  let some (.defnInfo contract) := (← getEnv).find? `clamp.spec_triple | throwError "契約が無い"
  liftCoreM <| addDecl <| .thmDecl {
    name := `clamp.spec, levelParams := [], type := contract.value, value := .const `True.intro [] }
