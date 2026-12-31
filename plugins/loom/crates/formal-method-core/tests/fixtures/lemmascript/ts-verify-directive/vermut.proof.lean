import «vermut.def»
set_option velvet.semantics.termination "total"
prove_correct vermut by
  velvet_vcgen [vermut] with finish [box]
