import { httpError, uid } from './util.js'

const PLAN_FIELDS = ['members', 'contacts', 'outside', 'meetNear', 'meetFar', 'routes', 'radio', 'medical', 'utilities', 'notes']
const CATEGORIES = new Set(['water', 'food', 'medicine', 'energy', 'tools', 'hygiene', 'other'])
const MAX_ITEMS = 2000
const LITERS_PER_DAY = 4
const KCAL_PER_DAY = 2000

function text(value, label, max, required = false) {
  const result = String(value ?? '').trim()
  if (result.length > max || (required && !result)) throw httpError(400, 'invalid_text', `${label} must have ${required ? '1' : '0'} to ${max} characters.`)
  return result
}

function amount(value, label) {
  const result = value === '' || value === null || value === undefined ? NaN : Number(value)
  if (!(result >= 0 && result <= 1_000_000)) throw httpError(400, 'invalid_amount', `${label} must be a number from 0 to 1,000,000.`)
  return result
}

function normalizeItem(input) {
  const category = String(input?.category || '')
  if (!CATEGORIES.has(category)) throw httpError(400, 'invalid_category', `Category must be one of: ${[...CATEGORIES].join(', ')}.`)
  const expires = input?.expires ? String(input.expires) : null
  if (expires && (!/^\d{4}-\d{2}-\d{2}$/.test(expires) || new Date(`${expires}T00:00:00Z`).toJSON?.()?.slice(0, 10) !== expires)) {
    throw httpError(400, 'invalid_date', 'The expiry date must be a real date such as 2027-05-31.')
  }
  return {
    name: text(input?.name, 'Name', 120, true),
    category,
    quantity: amount(input?.quantity, 'Quantity'),
    unit: text(input?.unit, 'Unit', 20),
    // Liters for water and kilocalories for food, so that days of supply can be counted.
    perUnit: ['water', 'food'].includes(category) ? amount(input?.perUnit || 0, 'Content per unit') : 0,
    expires,
    place: text(input?.place, 'Place', 120),
  }
}

/** Family plan, checklist and supplies. Everything stays in the library store on this device. */
export class HouseholdService {
  constructor({ store, catalog, now = () => new Date() }) {
    this.store = store
    this.catalog = catalog
    this.now = now
  }

  data() {
    return this.store.data.household
  }

  get() {
    const { people, plan, checked, items } = this.data()
    // Local calendar date: an item is still good on its last day.
    const now = this.now()
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const usable = items.filter((item) => !item.expires || item.expires >= today)
    const total = (category) => usable.filter((item) => item.category === category).reduce((sum, item) => sum + item.quantity * item.perUnit, 0)
    const water = total('water')
    const food = total('food')
    return {
      people,
      plan,
      checked,
      items: [...items].sort((a, b) => (a.expires || '9999').localeCompare(b.expires || '9999') || a.name.localeCompare(b.name)),
      today,
      supply: { waterLiters: water, foodKcal: food, waterDays: water / (people * LITERS_PER_DAY), foodDays: food / (people * KCAL_PER_DAY) },
    }
  }

  update(input) {
    const data = this.data()
    const next = {}
    if (input?.people !== undefined) {
      const people = Number(input.people)
      if (!Number.isInteger(people) || people < 1 || people > 1000) throw httpError(400, 'invalid_people', 'The number of people must be from 1 to 1000.')
      next.people = people
    }
    if (input?.plan !== undefined) next.plan = Object.fromEntries(PLAN_FIELDS.map((field) => [field, text(input.plan?.[field], 'Each field', 2000)]))
    if (input?.checked !== undefined) {
      const chosen = new Set(Array.isArray(input.checked) ? input.checked : [])
      next.checked = this.catalog.survival.checklist.map((entry) => entry.id).filter((id) => chosen.has(id))
    }
    Object.assign(data, next)
    this.store.scheduleSave()
    return this.get()
  }

  addItem(input) {
    const { items } = this.data()
    if (items.length >= MAX_ITEMS) throw httpError(409, 'inventory_full', `The inventory holds ${MAX_ITEMS} items. Delete some first.`)
    const item = { id: uid(), ...normalizeItem(input) }
    items.push(item)
    this.store.scheduleSave()
    return item
  }

  #find(id) {
    const item = this.data().items.find((entry) => entry.id === id)
    if (!item) throw httpError(404, 'item_not_found', 'That item is not in the inventory.')
    return item
  }

  updateItem(id, input) {
    const item = Object.assign(this.#find(id), normalizeItem(input))
    this.store.scheduleSave()
    return item
  }

  removeItem(id) {
    const { items } = this.data()
    items.splice(items.indexOf(this.#find(id)), 1)
    this.store.scheduleSave()
    return { removed: true }
  }

  /** Guides whose text contains every word of the query. */
  searchGuides(query) {
    const words = query.split(/\s+/).filter(Boolean)
    const match = (guide) => {
      const all = JSON.stringify([guide.name, guide.summary, guide.steps, guide.more, guide.never, guide.why, guide.choose]).toLowerCase()
      return words.length > 0 && words.every((word) => all.includes(word))
    }
    const pick = (guides, page) => guides.filter(match).map((guide) => ({ name: guide.name, summary: guide.summary, href: `#/${page}?guide=${guide.id}` }))
    return [...pick(this.catalog.survival.guides, 'survival'), ...pick(this.catalog.hardware.guides, 'hardware')].slice(0, 12)
  }
}
