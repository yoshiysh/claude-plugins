import «topmut.def»
set_option velvet.semantics.termination "total"
prove_correct topmut by
  velvet_vcgen [topmut] with finish [box]
