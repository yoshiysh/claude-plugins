import «natabs.def»
set_option velvet.semantics.termination "total"
prove_correct natabs by
  velvet_vcgen [natabs] with finish
