import { esc, icon } from '../ui.js'

export async function render(container, ctx) {
  const spec = await ctx.api('/api/openapi.json')
  if (!ctx.isActive()) return
  const groups = new Map()
  for (const [path, methods] of Object.entries(spec.paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      const [tag] = operation.tags
      groups.set(tag, [...(groups.get(tag) || []), { path, method, open: !operation.security.length }])
    }
  }
  container.innerHTML = `<section class="card mb"><h3>${icon('terminal')} Use Beacon from your own programs</h3>
      <p>Send <code>POST /api/auth/login</code> with <code>{"password": "…"}</code> and use the returned token as <code>Authorization: Bearer …</code>. The machine-readable OpenAPI description is at <code>/api/openapi.json</code>.</p></section>
    ${[...groups].sort(([a], [b]) => a.localeCompare(b)).map(([tag, rows]) => `<details class="card mb"><summary><strong>${esc(tag)}</strong> <span class="muted">${rows.length}</span></summary>
      <div class="table-wrap"><table class="table"><tbody>${rows.map((row) => `<tr><td><span class="chip mono">${esc(row.method.toUpperCase())}</span></td><td class="mono wrap-any">${esc(row.path)}</td><td>${row.open ? '<span class="chip">No sign-in</span>' : ''}</td></tr>`).join('')}</tbody></table></div></details>`).join('')}`
}
