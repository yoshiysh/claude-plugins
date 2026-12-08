import Evidence

open Lean

def main : IO UInt32 := do
  let input ← (← IO.getStdin).readToEnd
  let stdout ← IO.getStdout
  match Json.parse input >>= fromJson? with
  | .error reason =>
    (← IO.getStderr).putStrLn s!"Invalid evidence input: {reason}"
    return 2
  | .ok request =>
    match Evidence.check request with
    | none =>
      stdout.putStrLn (Json.mkObj [("ok", toJson true)]).compress
      return 0
    | some rejection =>
      stdout.putStrLn (Json.mkObj [
        ("ok", toJson false), ("item", toJson rejection.item), ("reason", toJson rejection.reason)
      ]).compress
      return 1
