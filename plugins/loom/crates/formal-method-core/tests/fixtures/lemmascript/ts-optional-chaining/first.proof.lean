import «first.def»

set_option velvet.semantics.termination "total"

prove_correct first by
  velvet_vcgen [first] with finish
