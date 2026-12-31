// Small fetch wrapper for the Beacon REST API. No dependencies.

export class ApiError extends Error {
  constructor(message, code = 'request_failed', status = 0, details = undefined) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
    this.details = details
  }
}

const SESSION_KEY = 'beacon-session'
let session = ''
try {
  session = localStorage.getItem(SESSION_KEY) || ''
} catch {
  // Private mode: the session lasts until the page is closed.
}

/** Store the session token. It is kept per origin, so other apps on this device never see it. */
export function setSession(token) {
  session = token || ''
  try {
    if (session) localStorage.setItem(SESSION_KEY, session)
    else localStorage.removeItem(SESSION_KEY)
  } catch {
    // Private mode.
  }
}

function authHeaders() {
  return session ? { Authorization: `Bearer ${session}` } : {}
}

/** An expired session sends the user back to the sign-in screen. */
function noticeSignedOut(status, code) {
  if (status !== 401 || !['auth_required', 'password_not_set'].includes(code) || !session) return
  setSession('')
  window.location.reload()
}

export async function api(path, { method = 'GET', body = undefined, signal = undefined } = {}) {
  const options = { method, headers: { Accept: 'application/json', ...authHeaders() }, signal }
  if (body instanceof FormData) {
    options.body = body
  } else if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json'
    options.body = JSON.stringify(body)
  }
  let response
  try {
    response = await fetch(path, options)
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    throw new ApiError('Could not reach the Beacon server. Check that it is running on your network.', 'network_error', 0)
  }
  let payload = null
  const text = await response.text()
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = null
    }
  }
  if (!response.ok) {
    const failure = payload?.error
    noticeSignedOut(response.status, failure?.code)
    throw new ApiError(
      failure?.message || `Request failed with HTTP ${response.status}.`,
      failure?.code || 'request_failed',
      response.status,
      failure?.details,
    )
  }
  return payload
}

/** Upload one file as multipart/form-data. */
export function uploadFile(path, file, field = 'file', fields = {}) {
  const form = new FormData()
  for (const [key, value] of Object.entries(fields)) form.append(key, String(value))
  form.append(field, file, file.name)
  return api(path, { method: 'POST', body: form })
}

/**
 * Stream a chat answer from POST /api/ai/chat. `onEvent(event, data)` receives
 * meta, sources, token, done and error events. Abort through `signal`.
 */
export async function streamChat(payload, { onEvent, signal } = {}) {
  let response
  try {
    response = await fetch('/api/ai/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...authHeaders() },
      body: JSON.stringify(payload),
      signal,
    })
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    throw new ApiError('Could not reach the Beacon server.', 'network_error', 0)
  }
  if (!response.ok) {
    let message = `Request failed with HTTP ${response.status}.`
    try {
      const body = await response.json()
      message = body?.error?.message || message
      noticeSignedOut(response.status, body?.error?.code)
    } catch {
      // Keep the generic message.
    }
    throw new ApiError(message, 'chat_failed', response.status)
  }
  if (!response.body) throw new ApiError('This browser cannot read streamed answers.', 'stream_unsupported', 0)

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const dispatch = (block) => {
    let event = 'message'
    const dataLines = []
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
    if (!dataLines.length) return
    let data = null
    try {
      data = JSON.parse(dataLines.join('\n'))
    } catch {
      data = dataLines.join('\n')
    }
    onEvent?.(event, data)
  }
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
      let index
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        if (block.trim() && !block.trim().startsWith(':')) dispatch(block)
      }
    }
    buffer += decoder.decode().replace(/\r\n/g, '\n')
    if (buffer.trim() && !buffer.trim().startsWith(':')) dispatch(buffer)
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // ignore
    }
  }
}

/** Save a protected file: a plain link cannot carry the session. */
export async function downloadFile(path, filename) {
  const response = await fetch(path, { headers: authHeaders() })
  if (!response.ok) {
    noticeSignedOut(response.status, 'auth_required')
    throw new ApiError(`The file could not be downloaded (HTTP ${response.status}).`, 'download_failed', response.status)
  }
  saveBlob(await response.blob(), filename)
}

export function saveBlob(blob, filename) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = filename
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
}

/** Send a very large file in consecutive parts so neither side holds it in memory. */
export async function uploadParts(path, file, { onProgress, signal } = {}) {
  const size = 16 * 1024 * 1024
  let result = null
  for (let offset = 0; offset < file.size; offset += size) {
    const response = await fetch(`${path}?offset=${offset}&total=${file.size}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', ...authHeaders() },
      body: file.slice(offset, offset + size),
      signal,
    })
    result = await response.json().catch(() => null)
    if (!response.ok) {
      noticeSignedOut(response.status, result?.error?.code)
      throw new ApiError(result?.error?.message || `The upload failed (HTTP ${response.status}).`, result?.error?.code, response.status)
    }
    onProgress?.(Math.min(1, (offset + size) / file.size))
  }
  return result
}
