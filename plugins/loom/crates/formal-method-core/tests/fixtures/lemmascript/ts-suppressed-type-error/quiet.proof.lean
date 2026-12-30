import «quiet.def»

set_option velvet.semantics.termination "total"

prove_correct quiet by
  velvet_vcgen [quiet] with finish
