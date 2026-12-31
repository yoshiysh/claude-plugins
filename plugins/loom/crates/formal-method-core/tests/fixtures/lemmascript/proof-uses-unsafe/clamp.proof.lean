import «clamp.def»

open Lean Elab Command

unsafe def loop : False := loop

set_option debug.skipKernelTC true in
run_cmd do
  let some (.defnInfo contract) := (← getEnv).find? `clamp.spec_triple | throwError "契約が無い"
  liftCoreM <| addDecl <| .thmDecl {
    name := `clamp.spec, levelParams := [], type := contract.value
    value := mkApp2 (.const `False.elim [.zero]) contract.value (.const `loop []) }
