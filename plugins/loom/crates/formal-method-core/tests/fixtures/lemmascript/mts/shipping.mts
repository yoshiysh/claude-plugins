type Parcel = { grams: number; express: boolean };

// 1 kg ごとに 300。端数の重さは数えず、急ぎは 500 を足す。
export function shippingCost(parcel: Parcel): number {
  //@ requires parcel.grams >= 0
  //@ ensures \result >= 0
  //@ ensures parcel.express ==> \result >= 500
  //@ ensures !parcel.express && parcel.grams < 1000 ==> \result === 0
  const base = Math.floor(parcel.grams / 1000) * 300;
  return parcel.express ? base + 500 : base;
}
