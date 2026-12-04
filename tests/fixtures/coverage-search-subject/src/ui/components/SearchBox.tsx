import { useState } from 'react';

interface Props {
  onSearch: (keyword: string) => void;
}

// 検索の入力欄。入力された言葉を親へ渡すだけにする。
export function SearchBox({ onSearch }: Props) {
  const [keyword, setKeyword] = useState('');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSearch(keyword);
      }}
    >
      <input
        type="search"
        value={keyword}
        onChange={(e) => setKeyword(e.target.value)}
        placeholder="商品を検索"
        aria-label="商品を検索"
      />
      <button type="submit">検索</button>
    </form>
  );
}
