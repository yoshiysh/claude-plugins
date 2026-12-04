interface Props {
  availability: 'available' | 'out_of_stock' | 'before_sales' | 'sales_ended';
}

// 売り切れの印の表示。販売可否の判定結果を受け取って印を描くだけにし、
// 判定そのものは domain が担う。
export function SoldOutBadge({ availability }: Props) {
  if (availability === 'available') return null;
  const label =
    availability === 'out_of_stock'
      ? '売り切れ'
      : availability === 'before_sales'
        ? '販売開始前'
        : '販売終了';
  return <span className="badge badge-sold-out">{label}</span>;
}
