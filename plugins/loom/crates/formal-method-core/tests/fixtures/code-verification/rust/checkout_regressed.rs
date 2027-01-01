use vstd::prelude::*;

verus! {

pub fn calc_shipping(total: u64) -> (fee: u64)
    ensures
        total >= 50 ==> fee == 0,
        total < 50 ==> fee == 5,
{
    if total >= 50 { 0 } else { 5 }
}

// 意図的な CI 回帰: discount == 0 の単体テストは通るが、値引き前金額を渡すため証明は落ちる
pub fn checkout_shipping(subtotal: u64, discount: u64) -> (fee: u64)
    requires
        discount <= subtotal,
    ensures
        subtotal - discount >= 50 ==> fee == 0,
        subtotal - discount < 50 ==> fee == 5,
{
    calc_shipping(subtotal)
}

}
