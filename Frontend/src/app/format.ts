const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
const date = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })
const longDate = new Intl.DateTimeFormat(undefined, {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
})

export const dayKey = (iso: string) => {
  const d = new Date(iso)
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

export function formatTime(iso: string): string {
  return iso ? time.format(new Date(iso)) : ''
}

/** Time for today, otherwise the short date. */
export function formatListTime(iso: string): string {
  if (!iso) return ''
  return dayKey(iso) === dayKey(new Date().toISOString())
    ? formatTime(iso)
    : date.format(new Date(iso))
}

export function formatDayHeading(iso: string, now = new Date()): string {
  if (dayKey(iso) === dayKey(now.toISOString())) return 'Today'
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (dayKey(iso) === dayKey(yesterday.toISOString())) return 'Yesterday'
  return longDate.format(new Date(iso))
}
