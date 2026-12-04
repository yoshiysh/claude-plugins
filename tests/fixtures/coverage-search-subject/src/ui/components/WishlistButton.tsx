interface Props {
  productId: string;
  saved: boolean;
  onToggle: (productId: string) => void;
}

// あとで買うのボタン。押すと控えの一覧へ出し入れする。
// 表示と操作の通知だけを持ち、一覧の管理は domain が担う。
export function WishlistButton({ productId, saved, onToggle }: Props) {
  return (
    <button type="button" aria-pressed={saved} onClick={() => onToggle(productId)}>
      {saved ? 'あとで買う済み' : 'あとで買う'}
    </button>
  );
}
