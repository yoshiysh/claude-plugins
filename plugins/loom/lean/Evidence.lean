import Lean

namespace Evidence

open Lean

structure Source where
  id : String
  version : String
  text : String
  deriving FromJson

structure Citation where
  source : String
  version : String
  quote : String
  deriving FromJson

structure Item where
  id : String
  cites : List Citation
  deriving FromJson

structure Request where
  sources : List Source
  items : List Item
  deriving FromJson

structure Rejection where
  item : String
  reason : String

def citationProblem (sources : List Source) (cite : Citation) : Option String :=
  match sources.find? (fun source => source.id == cite.source) with
  | none => some s!"unknown source: {cite.source}"
  | some source =>
    if source.version ≠ cite.version then
      some s!"source version mismatch: {cite.source}"
    else if cite.quote = "" then
      some "empty quotation"
    else if cite.quote.toList <:+: source.text.toList then
      none
    else
      some s!"quotation is absent from source: {cite.source}"

def itemProblem (sources : List Source) (item : Item) : Option Rejection :=
  if item.cites.isEmpty then
    some ⟨item.id, "no citations"⟩
  else
    (item.cites.findSome? (citationProblem sources)).map (Rejection.mk item.id)

def check (request : Request) : Option Rejection :=
  request.items.findSome? (itemProblem request.sources)

theorem citation_sound {sources : List Source} {cite : Citation}
    (accepted : citationProblem sources cite = none) :
    ∃ source ∈ sources, source.id = cite.source ∧ source.version = cite.version ∧
      cite.quote ≠ "" ∧ cite.quote.toList <:+: source.text.toList := by
  unfold citationProblem at accepted
  split at accepted
  · contradiction
  next source found =>
    refine ⟨source, List.mem_of_find?_eq_some found, ?_, ?_⟩
    · have sameId : (source.id == cite.source) = true := List.find?_some (p := fun candidate : Source => candidate.id == cite.source) found
      exact beq_iff_eq.mp sameId
    · split at accepted
      · contradiction
      next sameVersion =>
        split at accepted
        · contradiction
        next nonempty =>
          split at accepted
          next contained => exact ⟨by simpa using sameVersion, nonempty, contained⟩
          · contradiction

theorem check_sound {request : Request} (accepted : check request = none) :
    ∀ item ∈ request.items, item.cites ≠ [] ∧
      ∀ cite ∈ item.cites, ∃ source ∈ request.sources,
        source.id = cite.source ∧ source.version = cite.version ∧
          cite.quote ≠ "" ∧ cite.quote.toList <:+: source.text.toList := by
  intro item member
  have acceptedItem := List.findSome?_eq_none_iff.mp accepted item member
  unfold itemProblem at acceptedItem
  split at acceptedItem
  · contradiction
  next hasCitations =>
    refine ⟨by simpa using hasCitations, ?_⟩
    intro cite cited
    have noProblem := Option.map_eq_none_iff.mp acceptedItem
    exact citation_sound (List.findSome?_eq_none_iff.mp noProblem cite cited)

run_cmd do
  for axiomName in ← Lean.collectAxioms ``check_sound do
    unless [``propext, ``Quot.sound, ``Classical.choice].contains axiomName do
      throwError "Unexpected axiom in evidence proof: {axiomName}"

end Evidence
