// v1 stored calendar days on items and ISO timestamps on the document.
export function validDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value + 'T')
}

/** An IANA time zone name the runtime knows (e.g. "America/New_York"). */
export function validTimeZone(value) {
  if (typeof value !== 'string' || !value || value.length > 64) return false
  try { new Intl.DateTimeFormat('en-US', { timeZone: value }); return true } catch { return false }
}

export function validTime(value) {
  if (typeof value !== 'string' || !validDay(value.slice(0, 10))) return null
  if (value.length === 10) return value
  return /^T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value.slice(10)) && Number.isFinite(Date.parse(value)) ? value : null
}
