import «off.def»

set_option velvet.semantics.termination "total"

prove_correct off by
  velvet_vcgen [off] with finish
