// Helpers shared by the offline tools: numbers as people type them, and CSV files.

/** Accept both 1.5 and 1,5. Returns NaN for anything else. */
export function num(value) {
  const text = String(value ?? '').trim()
  return /^-?\d*[.,]?\d+$/.test(text) ? Number(text.replace(',', '.')) : NaN
}

export function toCsv(rows) {
  return rows.map((row) => row.map((cell) => {
    const text = String(cell ?? '')
    // A leading sign would make a spreadsheet run the text as a formula.
    const safe = /^[=+@\t\r]|^-(?![\d.])/.test(text) ? `'${text}` : text
    return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
  }).join(',')).join('\r\n')
}

export function downloadText(filename, rows) {
  const url = URL.createObjectURL(new Blob(['\ufeff', toCsv(rows)], { type: 'text/csv' }))
  const link = Object.assign(document.createElement('a'), { href: url, download: filename })
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** Battery and panel size for a steady load. Losses: 20 % reserve in the battery, 30 % in panel and wiring. */
export function solarPlan({ watts, days, sunHours }) {
  const dailyWh = watts * 24
  return { dailyWh, batteryWh: (dailyWh * days) / 0.8, batteryAh: (dailyWh * days) / 0.8 / 12.8, panelWatts: dailyWh / (sunHours * 0.7) }
}

/** EPA emergency table: drops of unscented household bleach. */
export function bleachDrops({ liters, percent, cloudy }) {
  const perGallon = percent === 8.25 ? 6 : 8
  return Math.max(1, Math.ceil((liters / 3.785) * perGallon * (cloudy ? 2 : 1)))
}
