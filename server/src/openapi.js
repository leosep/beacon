const GROUPS = {
  health: 'Health check', auth: 'Sign-in', portal: 'Public portal', bootstrap: 'Interface', dashboard: 'Interface', setup: 'Setup',
  settings: 'Settings', services: 'Apps', 'custom-apps': 'Apps', tiles: 'Apps', jobs: 'Background jobs', zim: 'Library',
  search: 'Library', maps: 'Offline maps', ai: 'AI assistant', medicine: 'Health reference', survival: 'Survival', radio: 'Radio', hardware: 'Hardware guides', benchmark: 'Benchmark', system: 'System', docs: 'Documentation', 'openapi.json': 'Documentation',
}
const VERBS = { GET: 'Read', POST: 'Run', PUT: 'Replace', PATCH: 'Change', DELETE: 'Delete' }

/** Describe every route straight from the router, so this can never drift from the code. */
export function buildOpenApi(router, { version }) {
  const paths = {}
  for (const route of router.routes) {
    const url = route.pattern.replace(/:([A-Za-z]+)/g, '{$1}')
    const segments = route.pattern.split('/').slice(2)
    const operation = {
      tags: [GROUPS[segments[0]] || 'Other'],
      summary: `${VERBS[route.method]} ${segments.map((part) => (part.startsWith(':') ? `one ${part.slice(1)}` : part.replace(/-/g, ' '))).join(' · ')}`,
      operationId: `${route.method.toLowerCase()}_${segments.map((part) => part.replace(/[^A-Za-z0-9]+/g, '')).join('_')}`,
      security: route.access === 'public' ? [] : [{ session: [] }],
      responses: {
        200: { description: 'Success' },
        default: { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      },
    }
    const parameters = route.keys.map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } }))
    if (parameters.length) operation.parameters = parameters
    if (['POST', 'PUT', 'PATCH'].includes(route.method)) {
      operation.requestBody = { content: { [route.stream ? 'application/octet-stream' : 'application/json']: { schema: route.stream ? { type: 'string', format: 'binary' } : { type: 'object' } } } }
    }
    paths[url] = { ...paths[url], [route.method.toLowerCase()]: operation }
  }
  return {
    openapi: '3.1.0',
    info: { title: 'Beacon API', version, description: 'Sign in with POST /api/auth/login and send the returned token as "Authorization: Bearer <token>".' },
    servers: [{ url: '/' }],
    paths,
    components: {
      securitySchemes: { session: { type: 'http', scheme: 'bearer' } },
      schemas: {
        Error: {
          type: 'object',
          properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, details: {} }, required: ['code', 'message'] } },
          required: ['error'],
        },
      },
    },
  }
}
