import «inner.def»

set_option velvet.semantics.termination "total"

prove_correct inner by
  velvet_vcgen [inner] with finish
