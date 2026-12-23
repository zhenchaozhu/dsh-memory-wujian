// Word cutting for memory search. Item content and queries go through this one segmenter, so a
// query splits the way the text did. There is no stored index (ADR-0007): store/search.mjs scores
// items in memory. A store from 0.8.0 or before drops the SQLite full-text index it kept.

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
export const words = text => [...segmenter.segment(text)].filter(part => part.isWordLike).map(part => part.segment)

/**
 * The tokens a text is matched on: its words, then cut the way SQLite's unicode61 tokenizer cut
 * them while the full-text index existed. Each character is lowercased on its own (Σ → σ, no final
 * form), Latin letters lose their diacritics (é → e), other scripts keep theirs, and anything but a
 * letter, digit or private-use character separates tokens, combining marks included. No
 * compatibility folding: full-width ＡＰＩ stays ａｐｉ and does not match API, as before.
 * Checked against FTS5 unicode61 on CJK, ASCII, full-width, Latin, Greek, Devanagari and symbol text.
 */
const fold = ch => (/\p{Script=Latin}/u.test(ch) ? ch.normalize('NFD').replace(/\p{M}/gu, '') : ch).toLowerCase()
export const tokens = text => [...words(String(text ?? '')).join(' ')].map(fold).join('')
  .split(/[^\p{L}\p{N}\p{Co}]+/u).filter(Boolean)

// Function words the segmenter returns as words. Left in a query they match nearly every item
// and fill the results with unrelated entries.
const STOP = new Set(('的 地 得 了 着 过 是 在 和 与 及 或 吗 呢 吧 啊 呀 嘛 也 就 都 还 又 把 被 给 我 你 您 他 她 它 ' +
  '我们 你们 他们 这 那 这个 那个 一个 一下 什么 怎么 怎样 如何 哪些 请 帮 再').split(' '))

/** The distinct words of a query, function words removed: what a search matches on. */
export const queryTerms = text => [...new Set(words(String(text ?? '')))].filter(term => !STOP.has(term))

/**
 * On open, inside the upgrade's transaction and before anything writes an item: the old index's
 * triggers call a function no connection registers any more, so they must go first. Throws, like
 * the rest of the upgrade, so a store that still has them stays closed rather than refusing writes.
 */
export function dropFullTextIndex(db) {
  db.exec(`DROP TRIGGER IF EXISTS memory_search_insert; DROP TRIGGER IF EXISTS memory_search_delete;
    DROP TRIGGER IF EXISTS memory_search_update; DROP TABLE IF EXISTS memory_search`)
  db.prepare("DELETE FROM meta WHERE key = 'memories_indexed'").run()
}
