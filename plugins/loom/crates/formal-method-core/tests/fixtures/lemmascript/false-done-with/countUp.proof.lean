import «countUp.def»

set_option velvet.semantics.termination "total"

prove_correct countUp by
  velvet_vcgen [countUp] with finish
