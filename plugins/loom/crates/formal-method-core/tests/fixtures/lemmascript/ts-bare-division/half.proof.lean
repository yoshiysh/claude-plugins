import «half.def»

set_option velvet.semantics.termination "total"

prove_correct half by
  velvet_vcgen [half] with finish
