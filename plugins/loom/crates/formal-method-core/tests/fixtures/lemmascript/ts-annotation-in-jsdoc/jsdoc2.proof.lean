import «jsdoc2.def»
set_option velvet.semantics.termination "total"
prove_correct jsdoc2 by
  velvet_vcgen [jsdoc2] with finish
