use vstd::prelude::*;

verus! {

pub fn calc_shipping(total: u64) -> (fee: u64)
    ensures
        total >= 50 ==> fee == 0,
        total < 50 ==> fee == 5,
{
    if total >= 50 { 0 } else { 5 }
}

// 呼び出し元の仕様抜けを修正: 値引き後金額（subtotal - discount）で送料無料を判定する
pub fn checkout_shipping(subtotal: u64, discount: u64) -> (fee: u64)
    requires
        discount <= subtotal,
    ensures
        subtotal - discount >= 50 ==> fee == 0,
        subtotal - discount < 50 ==> fee == 5,
{
    let discounted = subtotal - discount;
    calc_shipping(discounted)
}

}
