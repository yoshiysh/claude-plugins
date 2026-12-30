import «loopForever.def»

set_option velvet.semantics.termination "partial"

prove_correct loopForever by
  velvet_vcgen [loopForever] with finish
