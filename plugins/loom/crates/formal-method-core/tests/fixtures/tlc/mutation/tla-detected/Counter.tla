---- MODULE Counter ----
EXTENDS Naturals
CONSTANT Limit
VARIABLE x

Init == x = 0
Step == x <= Limit /\ x' = x + 1
Reset == x = Limit /\ x' = 0
Next == Step \/ Reset
Spec == Init /\ [][Next]_x

Inv == x <= 3
====
