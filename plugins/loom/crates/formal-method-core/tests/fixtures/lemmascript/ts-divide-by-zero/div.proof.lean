import «div.def»
set_option velvet.semantics.termination "total"
prove_correct div by
  velvet_vcgen [div] with finish
