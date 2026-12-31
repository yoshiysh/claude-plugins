import «controlFlow.def»

set_option velvet.semantics.termination "total"

prove_correct countSkipping by
  velvet_vcgen [countSkipping] with finish

prove_correct countDownTo by
  velvet_vcgen [countDownTo] with finish

prove_correct controlFlow by
  velvet_vcgen [controlFlow] with finish
