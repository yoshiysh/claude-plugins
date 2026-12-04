import { SearchService } from '../domain/search/search.service.js';
import { SearchSuggest } from '../domain/search/search-suggest.js';

// 検索の HTTP handler。domain の service への委譲に留める。
export class SearchController {
  constructor(
    private readonly searchService: SearchService,
    private readonly suggest: SearchSuggest,
  ) {}

  search(keyword: string, categoryId?: string) {
    return this.searchService.search(keyword, categoryId);
  }

  suggest(prefix: string) {
    return this.suggest.suggest(prefix);
  }
}
