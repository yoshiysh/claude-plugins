import «same.def»

set_option velvet.semantics.termination "total"

prove_correct same by
  velvet_vcgen [same] with finish
