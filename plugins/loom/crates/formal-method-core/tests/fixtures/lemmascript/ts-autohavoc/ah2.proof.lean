import «ah2.def»

set_option velvet.semantics.termination "total"

prove_correct ah2 by
  velvet_vcgen [ah2] with finish
