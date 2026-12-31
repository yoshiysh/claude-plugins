import «late.def»

set_option velvet.semantics.termination "total"

prove_correct late by
  velvet_vcgen [late] with finish
