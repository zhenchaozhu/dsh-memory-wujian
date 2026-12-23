// Wall-clock checks in the workbench's time zone: the window in which automatic consolidation may
// ask the model (store/config.mjs readConsolidationWindow), and the account day and hour the daily run follows.

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** `{ day: 'YYYY-MM-DD', minutes, weekday }` of `date` in `timeZone` (weekday 0 is Sunday). */
export function zonedTime(date, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' }).formatToParts(date).map(part => [part.type, part.value]))
  return { day: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute), weekday: WEEKDAYS.indexOf(parts.weekday) }
}

/** Minutes after midnight of `HH:MM`. */
export const minutesOf = text => { const [hour, minute] = text.split(':').map(Number); return hour * 60 + minute }

/** Whether `date` falls inside `window` in `timeZone`. */
export function inWindow(window, date, timeZone) {
  const { minutes, weekday } = zonedTime(date, timeZone)
  if (window.weekends && (weekday === 0 || weekday === 6)) return true
  const start = minutesOf(window.start), end = minutesOf(window.end)
  return start < end ? minutes >= start && minutes < end : start > end ? minutes >= start || minutes < end : false
}
