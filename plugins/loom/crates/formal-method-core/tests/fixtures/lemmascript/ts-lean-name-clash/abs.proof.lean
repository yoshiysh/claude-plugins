import «abs.def»
set_option velvet.semantics.termination "total"
prove_correct abs by
  velvet_vcgen [abs] with finish [Pure.abs]
