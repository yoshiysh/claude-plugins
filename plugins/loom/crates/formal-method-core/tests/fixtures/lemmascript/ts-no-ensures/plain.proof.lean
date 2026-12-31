import «plain.def»

set_option velvet.semantics.termination "total"

prove_correct plain by
  velvet_vcgen [plain] with finish
