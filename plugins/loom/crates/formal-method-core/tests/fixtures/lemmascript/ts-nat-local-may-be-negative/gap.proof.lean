import «gap.def»

set_option velvet.semantics.termination "total"

prove_correct gap by
  velvet_vcgen [gap] with finish
