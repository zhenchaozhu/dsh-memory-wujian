// Full-text index of memory items. memory_search holds each item's content cut by the
// runtime's segmenter under the item's id. Triggers keep it in line with the memories table,
// so every writer (whole document, one item, import) updates it.

// Writes and queries go through this one segmenter, so a query splits the way the text did.
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
export const words = text => [...segmenter.segment(text)].filter(part => part.isWordLike).map(part => part.segment)

export const MEMORY_SEARCH_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS memory_search USING fts5(id UNINDEXED, content, tokenize = 'unicode61');
CREATE TRIGGER IF NOT EXISTS memory_search_insert AFTER INSERT ON memories BEGIN
  INSERT INTO memory_search (id, content) VALUES (new.id, memory_words(new.content)); END;
CREATE TRIGGER IF NOT EXISTS memory_search_delete AFTER DELETE ON memories BEGIN
  DELETE FROM memory_search WHERE id = old.id; END;
CREATE TRIGGER IF NOT EXISTS memory_search_update AFTER UPDATE OF id, content ON memories BEGIN
  DELETE FROM memory_search WHERE id = old.id;
  INSERT INTO memory_search (id, content) VALUES (new.id, memory_words(new.content)); END;
`

/** The triggers call memory_words; every connection that writes memories registers it first. */
export function registerSegmenter(db) {
  db.function('memory_words', { deterministic: true }, text => words(String(text)).join(' '))
}

/** Rebuild the index from the table; part of the store's migration step. Caller holds a transaction. */
export function indexMemories(db) {
  db.exec('DELETE FROM memory_search; INSERT INTO memory_search (id, content) SELECT id, memory_words(content) FROM memories')
}

// Function words the segmenter returns as words. Left in a query they match nearly every item
// and fill the working set with unrelated entries; the index keeps them.
const STOP = new Set(('的 地 得 了 着 过 是 在 和 与 及 或 吗 呢 吧 啊 呀 嘛 也 就 都 还 又 把 被 给 我 你 您 他 她 它 ' +
  '我们 你们 他们 这 那 这个 那个 一个 一下 什么 怎么 怎样 如何 哪些 请 帮 再').split(' '))

/** The distinct words of a query, function words removed: what a search matches on. */
export const queryTerms = text => [...new Set(words(String(text ?? '')))].filter(term => !STOP.has(term))

/** Query terms joined with OR and quoted so FTS5 syntax in the text stays literal; '' when none. */
export const matchQuery = text => queryTerms(text).map(term => '"' + term.replaceAll('"', '""') + '"').join(' OR ')
