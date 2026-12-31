import «distance.def»

set_option velvet.semantics.termination "total"

prove_correct distance by
  velvet_vcgen [distance] with finish
