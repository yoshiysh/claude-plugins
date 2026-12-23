theory Loom_Convergence
  imports Main
begin

datatype phase = Running | Done | Halted

datatype st = St nat nat nat nat nat nat phase

fun unres :: "st \<Rightarrow> nat" where
  "unres (St u d n a b c z) = u"

fun dn :: "st \<Rightarrow> nat" where
  "dn (St u d n a b c z) = d"

fun tot :: "st \<Rightarrow> nat" where
  "tot (St u d n a b c z) = n"

fun ph :: "st \<Rightarrow> phase" where
  "ph (St u d n a b c z) = z"

fun mu :: "nat \<Rightarrow> st \<Rightarrow> nat" where
  "mu w (St u d n a b c z) = u + Suc w * b + 2 * a + c + (if z = Running then 1 else 0)"

inductive step :: "nat \<Rightarrow> st \<Rightarrow> st \<Rightarrow> bool" for w :: "nat" where
  resolve: "step w (St (Suc u) d n a b c Running) (St u (Suc d) n a b c Running)"
| divide: "k \<le> w \<Longrightarrow> step w (St (Suc u) d n a (Suc b) c Running) (St (Suc u + k) d (n + k) a b c Running)"
| reopen: "step w (St u (Suc d) n (Suc a) b c Running) (St (Suc u) d n a b c Running)"
| switch: "step w (St u d n a b (Suc c) Running) (St u d n a b c Running)"
| complete: "step w (St 0 d n a b c Running) (St 0 d n a b c Done)"
| halt: "step w (St u d n a b c Running) (St u d n a b c Halted)"

inductive free_step :: "st \<Rightarrow> st \<Rightarrow> bool" where
  free_resolve: "free_step (St (Suc u) d n a b c Running) (St u (Suc d) n a b c Running)"
| free_reopen: "free_step (St u (Suc d) n a b c Running) (St (Suc u) d n a b c Running)"

inductive_set reach :: "nat \<Rightarrow> st set" for w :: "nat" where
  init: "St u 0 u a b c Running \<in> reach w"
| go: "s \<in> reach w \<Longrightarrow> step w s t \<Longrightarrow> t \<in> reach w"

lemma inv: "s \<in> reach w \<Longrightarrow> dn s + unres s = tot s \<and> (ph s = Done \<longrightarrow> unres s = 0)"
  by (induct rule: reach.induct) (auto elim: step.cases)

lemma safe: "s \<in> reach w \<Longrightarrow> ph s = Done \<Longrightarrow> unres s = 0 \<and> dn s = tot s"
  using inv by fastforce

lemma decreases: "step w s t \<Longrightarrow> mu w t < mu w s"
  by (induct rule: step.induct) auto

lemma dec_at: "\<forall>i. step w (f i) (f (Suc i)) \<Longrightarrow> mu w (f (Suc n)) < mu w (f n)"
  by (simp add: decreases)

lemma bounded: "\<forall>i. step w (f i) (f (Suc i)) \<Longrightarrow> mu w (f n) + n \<le> mu w (f 0)"
  apply (induct n)
   apply simp
  apply (metis dec_at add_Suc_right Suc_leI add_less_mono1 le_trans)
  done

lemma terminates: "\<not> (\<forall>i. step w (f i) (f (Suc i)))"
  using bounded by (metis add_leD2 Suc_n_not_le_n)

fun loop :: "nat \<Rightarrow> st" where
  "loop i = (if even i then St (Suc 0) 0 (Suc 0) 0 0 0 Running else St 0 (Suc 0) (Suc 0) 0 0 0 Running)"

lemma loop_steps: "free_step (loop i) (loop (Suc i))"
  by (cases "even i") (auto intro: free_step.intros)

lemma free_run: "\<exists>f. \<forall>i. free_step (f i) (f (Suc i))"
  using loop_steps by blast

lemma budget_halt_is_not_success: "St (Suc 0) 0 (Suc 0) 0 0 0 Halted \<in> reach w"
  by (blast intro: reach.intros step.intros)

lemma success_reached: "St 0 (Suc 0) (Suc 0) 0 0 0 Done \<in> reach w"
  by (blast intro: reach.intros step.intros)

datatype snap = Ev "nat set" "nat set" "nat \<Rightarrow> nat" "nat \<Rightarrow> nat" phase

inductive_set evreach :: "snap set" where
  ev_init: "Ev R {} c e Running \<in> evreach"
| ev_divide: "Ev R S c e Running \<in> evreach \<Longrightarrow> N \<inter> S = {} \<Longrightarrow> Ev (R \<union> N) S c e Running \<in> evreach"
| ev_resolve: "Ev R S c e Running \<in> evreach \<Longrightarrow> i \<in> R \<Longrightarrow> Ev R (insert i S) c (e(i := c i)) Running \<in> evreach"
| ev_change: "Ev R S c e Running \<in> evreach \<Longrightarrow> Ev R (S - A) (\<lambda>i. if i \<in> A then Suc (c i) else c i) e Running \<in> evreach"
| ev_complete: "Ev R S c e Running \<in> evreach \<Longrightarrow> R \<subseteq> S \<Longrightarrow> Ev R S c e Done \<in> evreach"
| ev_halt: "Ev R S c e Running \<in> evreach \<Longrightarrow> Ev R S c e Halted \<in> evreach"

lemma einv: "s \<in> evreach \<Longrightarrow> (case s of Ev R S c e z \<Rightarrow> (\<forall>i\<in>S. e i = c i) \<and> (z = Done \<longrightarrow> R \<subseteq> S))"
  by (induct rule: evreach.induct) auto

lemma evsafe: "Ev R S c e Done \<in> evreach \<Longrightarrow> \<forall>i\<in>R. i \<in> S \<and> e i = c i"
  using einv by fastforce

theorem convergence: "(\<forall>s. s \<in> reach w \<longrightarrow> ph s = Done \<longrightarrow> unres s = 0 \<and> dn s = tot s) \<and> (\<forall>f. \<not> (\<forall>i. step w (f i) (f (Suc i)))) \<and> (\<exists>f. \<forall>i. free_step (f i) (f (Suc i))) \<and> (\<exists>s. s \<in> reach w \<and> ph s = Halted \<and> 0 < unres s) \<and> (\<exists>s. s \<in> reach w \<and> ph s = Done) \<and> (\<forall>R S c e. Ev R S c e Done \<in> evreach \<longrightarrow> (\<forall>i\<in>R. i \<in> S \<and> e i = c i))"
  using evsafe safe terminates free_run budget_halt_is_not_success success_reached by fastforce

end
