// Accept normal item IDs and the account-scoped IDs produced by credential migration.
// The settings page encodes the colon when it builds an item URL.
export function itemPathId(segment) {
  if (/^[\w-][\w.-]*$/.test(segment)) return segment
  const mapped = /^item(?::|%3[Aa])([0-9a-f]{64})$/.exec(segment)
  return mapped ? 'item:' + mapped[1] : null
}
