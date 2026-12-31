import «find.def»

set_option velvet.semantics.termination "total"

prove_correct find by
  velvet_vcgen [find] with finish
