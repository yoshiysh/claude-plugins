import «over.def»

set_option velvet.semantics.termination "total"

prove_correct over by
  velvet_vcgen [over] with finish
