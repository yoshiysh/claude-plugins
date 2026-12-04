import { SearchHistory } from './search-history.js';

// 検索候補の提示。入力の途中に対して、過去の検索と人気の言葉から候補を出す。
export class SearchSuggest {
  private static readonly POPULAR_TERMS = ['米', '水', '洗剤', '米粉パン', '非常食'];

  constructor(private readonly history: SearchHistory) {}

  suggest(prefix: string, memberId?: string): string[] {
    const normalized = prefix.trim();
    if (normalized === '') return [];
    const fromHistory = memberId
      ? this.history.recent(memberId).filter((t) => t.startsWith(normalized))
      : [];
    const fromPopular = SearchSuggest.POPULAR_TERMS.filter((t) => t.startsWith(normalized));
    return [...new Set([...fromHistory, ...fromPopular])].slice(0, 8);
  }
}
