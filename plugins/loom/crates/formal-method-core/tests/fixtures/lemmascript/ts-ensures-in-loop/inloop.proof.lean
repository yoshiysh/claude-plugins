import «inloop.def»

set_option velvet.semantics.termination "total"

prove_correct inloop by
  velvet_vcgen [inloop] with finish
