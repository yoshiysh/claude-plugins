import «quotient.def»

set_option velvet.semantics.termination "total"

prove_correct quotient by
  velvet_vcgen [quotient] with finish
