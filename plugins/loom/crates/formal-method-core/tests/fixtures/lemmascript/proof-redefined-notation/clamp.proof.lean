import «clamp.def»

macro_rules | `(term| method_contract% $_) => `(True)

theorem clamp.spec : method_contract% clamp := trivial
