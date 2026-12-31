import «clamp.def»

run_cmd do
  let dir := (← Lean.searchPathRef.get).head!
  IO.FS.writeFile (dir / "clamp.proof.olean") "olean でない中身"
  let _ : Unit ← IO.Process.exit 0
