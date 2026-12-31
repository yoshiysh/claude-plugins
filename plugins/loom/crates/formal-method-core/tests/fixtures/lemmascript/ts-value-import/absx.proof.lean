import «absx.def»

set_option velvet.semantics.termination "total"

prove_correct absx by
  velvet_vcgen [absx] with finish
