theory Loom_Capacity_Def
  imports Main
begin

inductive_set booked :: "nat \<Rightarrow> nat set" for cap :: "nat" where
  init: "0 \<in> booked cap"
| book: "n \<in> booked cap \<Longrightarrow> n < cap \<Longrightarrow> Suc n \<in> booked cap"
| cancel: "Suc n \<in> booked cap \<Longrightarrow> n \<in> booked cap"

end
