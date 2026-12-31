import { api, downloadFile, streamChat, uploadFile } from '../api.js'
import { markdown, openModal, serviceUrl, esc, fmtBytes, fmtMb, timeAgo, icon, iconSvg, statusBadge, toast, confirmDialog, promptDialog } from '../ui.js'

const TABS = [
  { id: 'chat', label: 'Chat' },
  { id: 'models', label: 'Models' },
  { id: 'documents', label: 'Documents' },
]
const ACCEPTED_FILES = '.txt,.md,.markdown,.csv,.tsv,.json,.log,.xml,.html,.htm,.yaml,.yml,.ini,.conf,.cfg,.sh,.py,.js,.mjs,.ts,.css,.sql,.rst,.adoc,.tex,.pdf'

/** Shrink a photo so a small computer can handle it. Returns base64 JPEG. */
async function shrinkImage(file) {
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error('That image format is not supported.')
  })
  const scale = Math.min(1, 1024 / Math.max(bitmap.width, bitmap.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(bitmap.width * scale))
  canvas.height = Math.max(1, Math.round(bitmap.height * scale))
  const draw = canvas.getContext('2d')
  draw.fillStyle = '#ffffff'
  draw.fillRect(0, 0, canvas.width, canvas.height)
  draw.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  bitmap.close()
  return canvas.toDataURL('image/jpeg', 0.8).split(',')[1]
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    // Browsers only offer the clipboard API over HTTPS; most Beacons use plain HTTP.
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    const copied = document.execCommand('copy')
    area.remove()
    if (!copied) throw new Error('This browser does not allow copying.')
  }
}

export async function render(container, ctx) {
  let tab = TABS.some((item) => item.id === ctx.query.tab) ? ctx.query.tab : 'chat'
  let status = null
  let modelsData = null
  let docs = null
  let chats = []
  let curatedModels = []
  let current = null
  let modelChoice = ''
  let useKnowledge = true
  let useLibrary = true
  let collection = ''
  let images = []
  let suggestions = []
  let kiwix = ''
  let requestedDocument = ctx.query.view || null
  let streaming = false
  let streamAbort = null
  let uploadBusy = false
  let docRefreshPending = false
  let modelPullPending = false
  let loadError = null
  let lastModelSnapshot = ''
  let lastDocSnapshot = ''

  async function safe(promise, fallback) {
    try {
      return await promise
    } catch {
      return fallback
    }
  }

  async function loadAll() {
    const [st, md, ch, dc] = await Promise.all([
      safe(api('/api/ai/status'), null),
      safe(api('/api/ai/models'), null),
      safe(api('/api/ai/chats'), { chats: [] }),
      safe(api('/api/ai/documents'), { documents: [], stats: null }),
    ])
    status = st
    modelsData = md
    chats = ch?.chats || []
    docs = dc || { documents: [], stats: null }
    if (!status && !modelsData) throw new Error('The AI service did not respond.')
    if (!modelChoice) modelChoice = status?.defaultModel || 'llama3.2:1b'
    lastModelSnapshot = modelSnapshot()
    lastDocSnapshot = docSnapshot()
  }

  function modelSnapshot() {
    return JSON.stringify((modelsData?.models || []).map((model) => [model.name, model.installed, model.pulling]))
  }

  function docSnapshot() {
    return JSON.stringify({
      stats: docs?.stats || null,
      docs: (docs?.documents || []).map((doc) => [doc.id, doc.status, doc.chunks, doc.indexedAt, doc.error, doc.indexing]),
    })
  }

  try {
    await loadAll()
  } catch (error) {
    if (!ctx.isActive()) return
    container.innerHTML = `<div class="card"><h3>AI Assistant unavailable</h3><p class="muted">${esc(error.message)}</p></div>`
    return
  }
  if (!ctx.isActive()) return

  function ollamaReady() {
    return Boolean(status?.ollama?.available)
  }

  function modelLabel(name) {
    const found = (modelsData?.models || []).find((model) => model.name === name)
    return found?.label || name
  }

  function installedModels() {
    return (modelsData?.models || []).filter((model) => model.installed)
  }

  // ── Status strip ─────────────────────────────────────────────────────────

  function statusStripHtml() {
    const ollama = status?.ollama || {}
    const qdrant = status?.qdrant || {}
    const stats = status?.stats || {}
    const baseModel = status?.defaultModel || 'llama3.2:1b'
    return `<span class="chip ${ollama.available ? 'ok' : 'amber'}">${icon('spark')} Ollama ${ollama.available ? `ready${ollama.version ? ` ${esc(ollama.version)}` : ''}` : 'offline'}</span>
      <span class="chip ${qdrant.available && qdrant.collectionReady ? 'ok' : ''}">${icon('database')} Qdrant ${qdrant.available ? (qdrant.collectionReady ? 'index ready' : 'no index yet') : 'offline'}</span>
      <span class="chip">${Number(stats.indexed || 0)} indexed · ${Number(stats.keywordOnly || 0)} keyword-only · ${Number(stats.chunks || 0)} passages</span>
      <span class="chip mono">default ${esc(baseModel)}</span>
      ${ollama.remote ? '<span class="chip teal">Remote Ollama</span>' : ''}
      ${ctx.state.setup?.profile === 'pi3' ? '<span class="chip amber">Pi 3: local AI not recommended</span>' : ''}`
  }

  function drawStatus() {
    const el = container.querySelector('#ai-status')
    if (el) el.innerHTML = statusStripHtml()
  }

  // ── Chat tab ─────────────────────────────────────────────────────────────

  function sourcesHtml(sources) {
    if (!sources || !sources.length) return ''
    return `<details class="chat-sources">
      <summary>${sources.length} source${sources.length === 1 ? '' : 's'} used</summary>
      <ul>${sources.map((source) => source.type === 'document'
        ? `<li><strong>${esc(source.title || source.filename || 'Document')}</strong>${source.score !== undefined ? ` <span class="muted">(relevance ${esc(String(source.score))})</span>` : ''}<br><span class="muted">${esc(source.excerpt || '')}</span></li>`
        : source.type === 'article'
        ? `<li><a href="${esc(kiwix + source.path)}" target="_blank" rel="noopener noreferrer"><strong>${esc(source.title)}</strong></a> <span class="chip">${esc(source.description || 'Library')}</span><br><span class="muted">${esc(source.excerpt || '')}</span></li>`
        : `<li><strong>${esc(source.title)}</strong> <span class="chip">${source.installed ? 'In your library' : 'Available to download'}</span><br><span class="muted">${esc(source.description || '')}</span></li>`).join('')}</ul>
    </details>`
  }

  function messageHtml(message, pending = false) {
    const role = message.role === 'user' ? 'user' : 'assistant'
    if (role === 'user') {
      return `<div class="chat-msg user"><span class="chat-avatar">${icon('note')}</span><div class="chat-bubble">${message.images ? `<span class="chip">${Number(message.images)} image${message.images === 1 ? '' : 's'}</span> ` : ''}${esc(message.content)}</div></div>`
    }
    if (pending) {
      return `<div class="chat-msg assistant" data-pending-bubble><span class="chat-avatar">${iconSvg('bolt')}</span><div class="grow"><div class="chat-bubble"><details data-stream-thinking hidden><summary class="small muted">Thinking…</summary><div class="small muted"></div></details><span data-stream-text>${esc(message.content || '')}</span><span class="stream-cursor" aria-hidden="true">▍</span><div data-stream-sources></div></div></div></div>`
    }
    const meta = []
    if (message.mode === 'ai') meta.push('<span class="chip teal">Local AI</span>')
    if (message.tiny) meta.push('<span class="chip amber">Very small model: check the sources, it is often wrong</span>')
    else if (message.mode === 'search') meta.push('<span class="chip amber">Keyword search — no model</span>')
    if (message.knowledgeMode === 'semantic') meta.push('<span class="chip">Semantic search</span>')
    else if (message.knowledgeMode === 'keyword') meta.push('<span class="chip">Keyword search</span>')
    if (message.stopped) meta.push('<span class="chip">Stopped</span>')
    return `<div class="chat-msg assistant"><span class="chat-avatar">${iconSvg('bolt')}</span><div class="grow"><div class="chat-bubble">${message.thinking ? `<details><summary class="small muted">Thinking</summary><div class="small muted">${esc(message.thinking)}</div></details>` : ''}<div class="answer">${markdown(message.content)}</div>${sourcesHtml(message.sources)}<div class="meta">${meta.join('')}<button type="button" class="link-btn" data-copy-answer>Copy</button></div></div></div></div>`
  }

  function chatListHtml() {
    if (!chats.length) return '<p class="small muted" style="margin:4px 2px">No conversations yet.</p>'
    return chats.map((chat) => `<div class="row nowrap-row gap-sm" style="gap:4px">
      <button type="button" class="chat-item${current?.id === chat.id ? ' active' : ''}" data-open-chat="${esc(chat.id)}" title="${esc(chat.title)}">
        <span class="chat-item-title">${esc(chat.title)}</span>
      </button>
      <button type="button" class="icon-btn small danger" data-delete-chat="${esc(chat.id)}" aria-label="Delete conversation ${esc(chat.title)}" title="Delete conversation">${icon('trash')}</button>
    </div>`).join('')
  }

  function modelSelectHtml(id = 'chat-model') {
    const installed = installedModels().map((model) => model.name)
    const names = [...new Set([modelChoice, ...installed].filter(Boolean))]
    if (!names.length) names.push(modelChoice || status?.defaultModel || 'llama3.2:1b')
    const options = names.map((name) => {
      const isInstalled = installed.includes(name)
      return `<option value="${esc(name)}"${name === modelChoice ? ' selected' : ''}>${esc(modelLabel(name))}${isInstalled ? '' : ' (not installed)'}</option>`
    }).join('')
    return `<select id="${id}" aria-label="Model" style="width:auto;max-width:230px">${options}</select>`
  }

  function chatHtml() {
    const messages = current?.messages || []
    const title = current?.title || 'New conversation'
    const hasUserMessages = messages.some((message) => message.role === 'user')
    return `<div class="chat-layout">
      <aside class="chat-side">
        <button type="button" class="btn primary block" id="chat-new" ${streaming ? 'disabled' : ''}>${icon('plus')} New conversation</button>
        <div class="chat-list" id="chat-list">${chatListHtml()}</div>
        <button type="button" class="btn small ghost" id="chat-delete-all">${icon('trash')} Delete all</button>
      </aside>
      <section class="chat-main">
        <div class="row between nowrap-row" style="padding:10px 14px;border-bottom:1px solid var(--line)">
          <div class="grow truncate"><strong id="chat-heading">${esc(title)}</strong><div class="small muted">${current ? `${messages.length} message${messages.length === 1 ? '' : 's'}` : 'Private — stays on this device'}</div></div>
          ${modelSelectHtml()}
          <button type="button" class="icon-btn small" id="chat-rename" aria-label="Rename conversation" title="Rename conversation" ${current && !streaming ? '' : 'disabled'}>${icon('edit')}</button>
        </div>
        <div class="chat-messages" id="chat-messages" aria-live="polite">
          ${messages.length ? messages.map((message) => messageHtml(message, Boolean(message.pending))).join('') : `
            <div class="empty" style="border:none">
              ${icon('spark')}
              <strong>Ask anything</strong>
              <span>Beacon answers from local models when Ollama is available, and from your uploaded documents and library metadata otherwise — clearly labelled.</span>
              <div class="chips" style="justify-content:center;margin-top:6px">
                ${suggestions.map((text, index) => `<button type="button" class="chip" data-suggestion="${index}" style="cursor:pointer">${esc(text)}</button>`).join('')}
              </div>
            </div>`}
        </div>
        <div class="composer">
          <textarea id="chat-input" rows="2" placeholder="Write a question… (Enter to send, Shift+Enter for a new line)" aria-label="Message" ${streaming ? 'disabled' : ''}></textarea>
          <div class="composer-row">
            <label class="check small"><input type="checkbox" id="opt-knowledge" ${useKnowledge ? 'checked' : ''} ${streaming ? 'disabled' : ''}><span>Search my documents</span></label>
            <label class="check small"><input type="checkbox" id="opt-library" ${useLibrary ? 'checked' : ''} ${streaming ? 'disabled' : ''}><span>Search the library</span></label>
            ${docs?.collections?.length ? `<select id="opt-collection" aria-label="Document collection" style="width:auto"><option value="">All documents</option>${docs.collections.map((name) => `<option ${name === collection ? 'selected' : ''}>${esc(name)}</option>`).join('')}</select>` : ''}
            <button type="button" class="btn small" id="chat-image" title="Needs a model that can see images">${icon('plus')} <span>${images.length ? `${images.length} image${images.length === 1 ? '' : 's'}` : 'Image'}</span></button><input type="file" id="chat-image-file" accept="image/*" multiple hidden>
            <span class="grow"></span>
            <button type="button" class="btn danger" id="chat-stop" ${streaming ? '' : 'hidden'}>${icon('stop')} Stop</button>
            <button type="button" class="btn primary" id="chat-send" ${streaming ? 'disabled' : ''}>${icon('send')} Send</button>
          </div>
        </div>
      </section>
    </div>`
  }

  function drawChatList() {
    const list = container.querySelector('#chat-list')
    if (list) list.innerHTML = chatListHtml()
    bindChatList()
  }

  function scrollMessages() {
    const box = container.querySelector('#chat-messages')
    if (box) box.scrollTop = box.scrollHeight
  }

  function bindChatList() {
    container.querySelectorAll('[data-open-chat]').forEach((button) => {
      button.addEventListener('click', () => openChat(button.dataset.openChat))
    })
    container.querySelectorAll('[data-delete-chat]').forEach((button) => {
      button.addEventListener('click', async (event) => {
        event.stopPropagation()
        await deleteChat(button.dataset.deleteChat)
      })
    })
  }

  function bindChat() {
    const input = container.querySelector('#chat-input')
    const sendButton = container.querySelector('#chat-send')
    const stopButton = container.querySelector('#chat-stop')
    container.querySelector('#chat-new')?.addEventListener('click', () => {
      if (streaming) return
      current = null
      drawChat()
      container.querySelector('#chat-input')?.focus()
    })
    container.querySelector('#chat-rename')?.addEventListener('click', renameChat)
    container.querySelector('#chat-delete-all')?.addEventListener('click', async () => {
      if (streaming || !chats.length) return
      if (!(await confirmDialog({ title: 'Delete every conversation?', message: `All ${chats.length} conversations are removed. This cannot be undone.`, confirmLabel: 'Delete all', danger: true }))) return
      try {
        await api('/api/ai/chats', { method: 'DELETE' })
        chats = []
        current = null
        drawChat()
      } catch (error) {
        toast(error.message, 'err')
      }
    })
    container.querySelector('#opt-collection')?.addEventListener('change', (event) => { collection = event.target.value })
    const picker = container.querySelector('#chat-image-file')
    const imageLabel = () => { container.querySelector('#chat-image span:last-child').textContent = images.length ? `${images.length} image${images.length === 1 ? '' : 's'}` : 'Image' }
    container.querySelector('#chat-image')?.addEventListener('click', () => {
      // A second click clears the choice.
      if (images.length) {
        images = []
        imageLabel()
      } else picker.click()
    })
    picker?.addEventListener('change', async () => {
      try {
        images = await Promise.all([...picker.files].slice(0, 3).map(shrinkImage))
      } catch (error) {
        toast(error.message, 'err')
      }
      picker.value = ''
      imageLabel()
    })
    container.querySelector('#chat-messages')?.addEventListener('click', (event) => {
      const button = event.target.closest('[data-copy-answer]')
      if (!button) return
      const text = button.closest('.chat-bubble').querySelector('.answer').innerText
      copyText(text).then(() => toast('Copied.'), (error) => toast(error.message, 'err'))
    })
    container.querySelector('#chat-model')?.addEventListener('change', (event) => {
      modelChoice = event.target.value
    })
    container.querySelector('#opt-knowledge')?.addEventListener('change', (event) => { useKnowledge = event.target.checked })
    container.querySelector('#opt-library')?.addEventListener('change', (event) => { useLibrary = event.target.checked })
    input?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault()
        sendMessage()
      }
    })
    input?.addEventListener('input', () => {
      input.style.height = 'auto'
      input.style.height = `${Math.min(180, input.scrollHeight)}px`
    })
    container.querySelectorAll('[data-suggestion]').forEach((button) => {
      button.addEventListener('click', () => {
        if (streaming) return
        const text = suggestions[Number(button.dataset.suggestion)]
        const box = container.querySelector('#chat-input')
        if (box) box.value = text
        sendMessage()
      })
    })
    sendButton?.addEventListener('click', () => sendMessage())
    stopButton?.addEventListener('click', () => {
      streamAbort?.abort()
    })
    bindChatList()
    if (input && !streaming) {
      try {
        input.focus({ preventScroll: true })
      } catch {
        // ignore
      }
      scrollMessages()
    }
  }

  function drawChat() {
    if (!ctx.isActive()) return
    const panel = container.querySelector('#ai-panel')
    if (panel) {
      panel.innerHTML = chatHtml()
      bindChat()
    }
  }

  async function refreshChats() {
    try {
      const result = await api('/api/ai/chats')
      chats = result.chats || []
    } catch {
      // keep list
    }
  }

  async function openChat(id) {
    if (streaming) return
    try {
      const session = await api(`/api/ai/chats/${encodeURIComponent(id)}`)
      if (!ctx.isActive()) return
      current = session
      drawChat()
    } catch (error) {
      toast(error.message, 'err')
    }
  }

  async function renameChat() {
    if (!current || streaming) return
    const title = await promptDialog({ title: 'Rename conversation', label: 'Title', value: current.title, confirmLabel: 'Rename' })
    if (title === null) return
    try {
      const updated = await api(`/api/ai/chats/${encodeURIComponent(current.id)}`, { method: 'PATCH', body: { title } })
      current.title = updated.title || title
      const summary = chats.find((chat) => chat.id === current.id)
      if (summary) summary.title = current.title
      drawChat()
      toast('Conversation renamed.')
    } catch (error) {
      toast(error.message, 'err')
    }
  }

  async function deleteChat(id) {
    if (streaming) return
    const summary = chats.find((chat) => chat.id === id)
    const ok = await confirmDialog({ title: 'Delete conversation?', message: `Delete “${summary?.title || 'this conversation'}”? This cannot be undone.`, confirmLabel: 'Delete', danger: true })
    if (!ok) return
    try {
      await api(`/api/ai/chats/${encodeURIComponent(id)}`, { method: 'DELETE' })
      chats = chats.filter((chat) => chat.id !== id)
      if (current?.id === id) current = null
      if (tab === 'chat') drawChat()
      toast('Conversation deleted.')
    } catch (error) {
      toast(error.message, 'err')
    }
  }

  function setComposerDisabled(disabled) {
    const input = container.querySelector('#chat-input')
    const send = container.querySelector('#chat-send')
    const stop = container.querySelector('#chat-stop')
    const model = container.querySelector('#chat-model')
    const newBtn = container.querySelector('#chat-new')
    if (input) input.disabled = disabled
    if (send) send.disabled = disabled
    if (model) model.disabled = disabled
    if (newBtn) newBtn.disabled = disabled
    if (stop) stop.hidden = !disabled
  }

  async function sendMessage() {
    if (streaming) return
    const input = container.querySelector('#chat-input')
    const text = (input?.value || '').trim()
    if (!text) {
      toast('Write a question first.', 'err')
      input?.focus()
      return
    }
    if (text.length > 4000) {
      toast('Questions can be at most 4000 characters.', 'err')
      return
    }
    streaming = true
    streamAbort = new AbortController()
    const tempId = `pending-${Date.now()}`
    const session = current || { id: tempId, title: text.replace(/\s+/g, ' ').slice(0, 48), messages: [] }
    if (!current) {
      current = session
      current.pending = true
    }
    const sentImages = images
    images = []
    const userMessage = { role: 'user', content: text, ...(sentImages.length ? { images: sentImages.length } : {}), createdAt: new Date().toISOString() }
    const assistantMessage = { role: 'assistant', content: '', mode: null, sources: [], knowledgeMode: null, createdAt: new Date().toISOString(), pending: true }
    session.messages.push(userMessage, assistantMessage)
    if (input) input.value = ''
    const wasNew = current.id === tempId || current.pending
    if (wasNew) {
      drawChat()
    } else {
      // Append the two new bubbles without re-rendering the whole transcript.
      const box = container.querySelector('#chat-messages')
      if (box) {
        const empty = box.querySelector('.empty')
        if (empty) empty.remove()
        box.insertAdjacentHTML('beforeend', messageHtml(userMessage) + messageHtml(assistantMessage, true))
      }
    }
    setComposerDisabled(true)
    scrollMessages()
    const heading = container.querySelector('#chat-heading')
    if (heading) heading.textContent = current.title

    let streamedText = ''
    let finishedNormally = false

    const textEl = () => container.querySelector('[data-stream-text]')
    const sourcesEl = () => container.querySelector('[data-stream-sources]')
    const pendingBubble = () => container.querySelector('[data-pending-bubble]')

    try {
      await streamChat(
        {
          sessionId: current.pending ? null : current.id,
          message: text,
          model: modelChoice || undefined,
          useKnowledge,
          useLibrary,
          collection: collection || undefined,
          images: sentImages.length ? sentImages : undefined,
        },
        {
          signal: streamAbort.signal,
          onEvent: (event, data) => {
            if (!ctx.isActive()) return
            if (event === 'meta' && data) {
              if (data.sessionId && current && current.id !== data.sessionId) current.id = data.sessionId
              if (current) {
                current.pending = false
                if (data.model) current.model = data.model
              }
              if (data.created !== undefined || !chats.some((chat) => chat.id === data.sessionId)) {
                if (!chats.some((chat) => chat.id === data.sessionId)) {
                  chats.unshift({ id: data.sessionId, title: current?.title || text.slice(0, 48), model: data.model, updatedAt: new Date().toISOString(), messageCount: 2, preview: text })
                }
              }
              drawChatList()
            } else if (event === 'sources' && data) {
              assistantMessage.sources = data.sources || []
              assistantMessage.knowledgeMode = data.knowledgeMode || null
              const holder = sourcesEl()
              if (holder) holder.innerHTML = sourcesHtml(assistantMessage.sources)
              scrollMessages()
            } else if (event === 'thinking' && data) {
              assistantMessage.thinking = (assistantMessage.thinking || '') + (data.text || '')
              const holder = container.querySelector('[data-stream-thinking]')
              if (holder) {
                holder.hidden = false
                holder.lastElementChild.textContent = assistantMessage.thinking
              }
            } else if (event === 'token' && data) {
              streamedText += data.text || ''
              assistantMessage.content = streamedText
              const node = textEl()
              if (node) node.textContent = streamedText
              scrollMessages()
            } else if (event === 'done' && data) {
              finishedNormally = true
              if (data.message) {
                assistantMessage.content = data.message.content ?? streamedText
                assistantMessage.mode = data.message.mode || null
                assistantMessage.tiny = Boolean(data.message.tiny)
                assistantMessage.sources = data.message.sources || assistantMessage.sources
                assistantMessage.knowledgeMode = data.message.knowledgeMode || assistantMessage.knowledgeMode
              }
              assistantMessage.pending = false
              if (data.session) {
                if (current) {
                  current.title = data.session.title || current.title
                  current.model = data.session.model || current.model
                }
                const index = chats.findIndex((chat) => chat.id === data.session.id)
                if (index >= 0) chats[index] = { ...chats[index], ...data.session }
                else chats.unshift(data.session)
              }
            } else if (event === 'error' && data) {
              assistantMessage.error = data.message || 'The assistant could not answer that question.'
            }
          },
        },
      )
      if (!finishedNormally && !assistantMessage.content) {
        assistantMessage.error = assistantMessage.error || 'The answer stopped before it finished.'
      }
    } catch (error) {
      if (error?.name === 'AbortError') {
        assistantMessage.stopped = true
        if (!assistantMessage.content) assistantMessage.content = 'Answer stopped.'
      } else {
        assistantMessage.error = error?.message || 'The assistant could not answer that question.'
      }
    }

    assistantMessage.pending = false
    streaming = false
    streamAbort = null
    if (!ctx.isActive()) return

    // Finalize the pending bubble in place.
    const bubble = pendingBubble()
    if (bubble && assistantMessage.content && !assistantMessage.error) {
      bubble.outerHTML = messageHtml(assistantMessage)
    } else if (bubble) {
      const textNode = bubble.querySelector('[data-stream-text]')
      const body = assistantMessage.error
        ? `${assistantMessage.content ? `${assistantMessage.content}\n\n` : ''}${assistantMessage.error}`
        : assistantMessage.content || 'No answer was returned.'
      if (textNode) textNode.textContent = body
      bubble.querySelector('.stream-cursor')?.remove()
      const holder = bubble.querySelector('[data-stream-sources]')
      if (holder && assistantMessage.sources?.length) holder.innerHTML = sourcesHtml(assistantMessage.sources)
      const meta = []
      if (assistantMessage.mode === 'ai') meta.push('<span class="chip teal">Local AI</span>')
      if (assistantMessage.tiny) meta.push('<span class="chip amber">Very small model: check the sources, it is often wrong</span>')
      else if (assistantMessage.mode === 'search') meta.push('<span class="chip amber">Keyword search — no model</span>')
      if (assistantMessage.knowledgeMode === 'semantic') meta.push('<span class="chip">Semantic search</span>')
      else if (assistantMessage.knowledgeMode === 'keyword') meta.push('<span class="chip">Keyword search</span>')
      if (assistantMessage.stopped) meta.push('<span class="chip">Stopped</span>')
      if (meta.length) bubble.querySelector('.chat-bubble')?.insertAdjacentHTML('beforeend', `<div class="meta">${meta.join('')}</div>`)
    }
    if (assistantMessage.error) {
      toast(assistantMessage.error, 'err')
      if (!assistantMessage.content) assistantMessage.content = assistantMessage.error
    }
    setComposerDisabled(false)
    const imageText = container.querySelector('#chat-image span:last-child')
    if (imageText) imageText.textContent = 'Image'
    if (wasNew && assistantMessage.mode === 'ai' && current?.id) {
      const { id } = current
      api(`/api/ai/chats/${encodeURIComponent(id)}/title`, { method: 'POST' }).then((summary) => {
        const entry = chats.find((chat) => chat.id === id)
        if (entry) entry.title = summary.title
        if (!ctx.isActive()) return
        if (current?.id === id) {
          current.title = summary.title
          const headingEl = container.querySelector('#chat-heading')
          if (headingEl) headingEl.textContent = summary.title
        }
        drawChatList()
      }).catch(() => {})
    }
    if (current?.id && !String(current.id).startsWith('pending-')) {
      // Keep the local transcript as the source of truth; sync summaries quietly.
      await refreshChats()
      if (!ctx.isActive()) return
      const summary = chats.find((chat) => chat.id === current.id)
      if (summary) {
        current.title = summary.title || current.title
        const headingEl = container.querySelector('#chat-heading')
        if (headingEl) headingEl.textContent = current.title
      }
      drawChatList()
    }
    container.querySelector('#chat-input')?.focus()
  }

  // ── Models tab ───────────────────────────────────────────────────────────

  function modelCardHtml(model) {
    const sizeLabel = model.sizeBytes ? fmtBytes(model.sizeBytes) : fmtMb(model.sizeMB)
    const unavailable = model.supported === false
    return `<article class="app-card">
      <div class="app-card-top">
        <span class="app-icon">${iconSvg(model.fromCatalog ? 'spark' : 'database')}</span>
        <div class="grow">
          <div class="app-name">${esc(model.label || model.name)}${model.recommended ? ' <span class="chip amber">Recommended</span>' : ''}</div>
          <div class="app-by mono">${esc(model.name)}</div>
          <div class="chips" style="margin-top:6px">
            ${sizeLabel !== '—' ? `<span class="chip">${esc(sizeLabel)}</span>` : ''}
            ${model.minMemoryMB ? `<span class="chip">needs ~${esc(fmtMb(model.minMemoryMB))} RAM</span>` : ''}
            ${model.parameterSize ? `<span class="chip">${esc(model.parameterSize)}</span>` : ''}
            ${model.quantization ? `<span class="chip mono">${esc(model.quantization)}</span>` : ''}
          </div>
        </div>
        ${model.pulling ? '<span class="status installing"><span class="dot"></span>Pulling</span>'
          : model.loaded ? '<span class="status running"><span class="dot"></span>In memory</span>'
          : model.installed ? '<span class="status running"><span class="dot"></span>Installed</span>'
          : unavailable ? '<span class="status error"><span class="dot"></span>Not for this device</span>'
          : '<span class="status"><span class="dot"></span>Not installed</span>'}
      </div>
      <div class="app-desc">${esc(model.description || '')}</div>
      <div class="app-foot">
        <span class="small muted">${(model.tags || []).map((tagText) => esc(tagText)).join(' · ')}</span>
        <div class="row gap-sm">
          ${modelsData?.type === 'openai' ? '' : model.installed
            ? `<button type="button" class="btn small danger" data-delete-model="${esc(model.name)}">${icon('trash')} Delete</button>`
            : `<button type="button" class="btn small primary" data-pull-model="${esc(model.name)}" ${model.pulling || unavailable || !ollamaReady() ? 'disabled' : ''}>${icon('download')} ${model.pulling ? 'Pulling…' : 'Pull model'}</button>`}
        </div>
      </div>
      ${unavailable ? '<div class="notice warn small">This model is too heavy for the selected profile or needs a different CPU architecture.</div>' : ''}
    </article>`
  }

  function modelsHtml() {
    const models = modelsData?.models || []
    const ready = ollamaReady()
    return `
      ${!ready ? `<div class="notice warn mb row between">
        <span>${icon('alert')} Ollama is not reachable yet. Install or start the AI Assistant on the Apps page. Devices with 1 GB of memory can use the Small AI Assistant. Chat still answers from documents using keyword search.</span>
        <a class="btn small primary" href="#/apps">Open Apps</a>
      </div>` : ''}
      ${status?.remoteUrl ? `<div class="notice mb small">${icon('link')} Using a remote AI server at <span class="mono">${esc(status.remoteUrl)}</span>. Models are stored on that server.</div>` : ''}
      <div class="row between mb">
        <div><h3>Local models</h3><div class="muted small">Pull a model once and it works offline. Smaller models respond faster on Raspberry Pi 4 boards.</div></div>
        <div class="row gap-sm">${models.some((model) => model.loaded) ? '<button type="button" class="btn small" id="models-unload">Free memory</button>' : ''}<a class="btn small" href="#/settings?tab=assistant">${icon('settings')} Settings</a><button type="button" class="btn small" id="models-refresh">${icon('refresh')} Refresh</button></div>
      </div>
      ${ready && modelsData?.type !== 'openai' ? `<form class="card tight mb" id="pull-form"><div class="row"><input id="pull-name" type="text" maxlength="120" required placeholder="Any model from the Ollama library, for example gemma3:1b" aria-label="Model name" style="flex:1 1 220px"><button class="btn" type="submit">${icon('download')} Pull</button></div></form>` : ''}
      <div class="grid wide">
        ${models.length ? models.map(modelCardHtml).join('') : '<div class="empty">No models are listed for this device.</div>'}
      </div>
      <section class="card mt">
        <div class="card-head"><h3>${icon('database')} Embedding model</h3>${modelsData?.embeddingInstalled ? '<span class="status running"><span class="dot"></span>Installed</span>' : '<span class="status"><span class="dot"></span>Not installed</span>'}</div>
        <p class="small muted">Used to turn uploaded documents into vectors for semantic search in Qdrant. Without it, documents are still searchable by keywords. <span class="mono">${esc(modelsData?.embeddingModel || status?.embeddingModel || 'nomic-embed-text')}</span></p>
        ${modelsData?.embeddingInstalled ? '' : `<button type="button" class="btn small primary" id="pull-embedding" ${!ready ? 'disabled' : ''}>${icon('download')} Install embedding model</button>`}
      </section>`
  }

  function bindModels() {
    container.querySelector('#models-refresh')?.addEventListener('click', async () => {
      await reloadModels()
      toast('Model list refreshed.')
    })
    container.querySelector('#models-unload')?.addEventListener('click', async () => {
      try {
        await api('/api/ai/models/unload', { method: 'POST' })
        await reloadModels()
      } catch (error) {
        toast(error.message, 'err')
      }
    })
    container.querySelector('#pull-form')?.addEventListener('submit', async (event) => {
      event.preventDefault()
      const name = container.querySelector('#pull-name').value.trim()
      try {
        await api('/api/ai/models/pull', { method: 'POST', body: { name } })
        toast(`Pull started: ${name}. Follow progress on the Jobs page.`)
        await reloadModels()
      } catch (error) {
        toast(error.message, 'err')
      }
    })
    container.querySelectorAll('[data-pull-model]').forEach((button) => {
      button.addEventListener('click', async () => {
        try {
          button.disabled = true
          await api('/api/ai/models/pull', { method: 'POST', body: { name: button.dataset.pullModel } })
          toast(`Pull started: ${button.dataset.pullModel}. Follow progress on the Jobs page.`)
          await reloadModels()
        } catch (error) {
          toast(error.message, 'err')
          button.disabled = false
        }
      })
    })
    container.querySelectorAll('[data-delete-model]').forEach((button) => {
      button.addEventListener('click', async () => {
        const name = button.dataset.deleteModel
        const ok = await confirmDialog({ title: 'Delete model?', message: modelsData?.remote ? `“${name}” is stored on your remote AI server, and other people may use it. Delete it from that server?` : `Delete “${name}” from Ollama? You can pull it again later.`, confirmLabel: 'Delete', danger: true })
        if (!ok) return
        try {
          await api(`/api/ai/models?name=${encodeURIComponent(name)}${modelsData?.remote ? '&remote=1' : ''}`, { method: 'DELETE' })
          toast(`Deleted ${name}.`)
          await reloadModels()
        } catch (error) {
          toast(error.message, 'err')
        }
      })
    })
    container.querySelector('#pull-embedding')?.addEventListener('click', async () => {
      try {
        const result = await api('/api/ai/models/embedding/install', { method: 'POST' })
        toast(`Pulling ${result.model || 'embedding model'}…`)
        await reloadModels()
      } catch (error) {
        toast(error.message, 'err')
      }
    })
  }

  async function reloadModels() {
    modelsData = await safe(api('/api/ai/models'), modelsData)
    status = await safe(api('/api/ai/status'), status)
    lastModelSnapshot = modelSnapshot()
    if (!ctx.isActive()) return
    drawStatus()
    if (tab === 'models') drawPanel()
  }

  // ── Documents tab ────────────────────────────────────────────────────────

  function documentStatusBadge(doc) {
    if (doc.indexing || ['queued', 'indexing'].includes(doc.status)) return statusBadge('indexing', 'Indexing')
    if (doc.status === 'indexed') return statusBadge('indexed', doc.embedded ? 'Indexed (semantic)' : 'Indexed')
    if (doc.status === 'stored') return statusBadge('stored', 'Keyword only')
    if (doc.status === 'error') return statusBadge('error', 'Error')
    return statusBadge(doc.status)
  }

  function documentsHtml() {
    const list = docs?.documents || []
    const stats = docs?.stats || status?.stats || {}
    return `
      <section class="card mb">
        <div class="card-head"><h3>${icon('upload')} Add a document</h3><span class="muted small">Text, Markdown, HTML, CSV, JSON, code files and PDF</span></div>
        <p class="small muted">Uploaded files are stored privately in Beacon and split into passages. With the embedding model and Qdrant running they become vector search results for the assistant; otherwise keywords are indexed and search keeps working offline.</p>
        <div class="row">
          <input id="doc-file" type="file" accept="${ACCEPTED_FILES}" aria-label="Choose a document" style="flex:1 1 220px" multiple>
          <input id="doc-collection" type="text" maxlength="60" list="doc-collections" placeholder="Collection (optional)" aria-label="Collection" style="flex:0 1 190px"><datalist id="doc-collections">${(docs?.collections || []).map((name) => `<option value="${esc(name)}"></option>`).join('')}</datalist>
          <button type="button" class="btn primary" id="doc-upload" ${uploadBusy ? 'disabled' : ''}>${uploadBusy ? '<span class="spinner"></span>' : icon('upload')} Upload and index</button>
        </div>
      </section>
      <div class="chips mb">
        <span class="chip">${Number(stats.total || 0)} documents</span>
        <span class="chip ok">${Number(stats.indexed || 0)} indexed</span>
        <span class="chip amber">${Number(stats.keywordOnly || 0)} keyword-only</span>
        <span class="chip">${Number(stats.chunks || 0)} passages</span>
        ${stats.error ? `<span class="chip err">${Number(stats.error)} error${Number(stats.error) === 1 ? '' : 's'}</span>` : ''}
        ${stats.indexing ? `<span class="chip">${Number(stats.indexing)} indexing</span>` : ''}
        <span class="grow"></span>
        <button type="button" class="btn small" id="docs-reindex-all" ${!list.length ? 'disabled' : ''}>${icon('refresh')} Reindex all</button>
      </div>
      <section class="card flush">
        ${list.length ? `<div style="padding:6px 16px">${list.map((doc) => `
          <div class="list-item">
            <span class="doc-pill">${esc((doc.filename.split('.').pop() || 'doc').slice(0, 5))}</span>
            <div class="list-main">
              <div class="list-title"><button type="button" class="link-btn" data-view-doc="${esc(doc.id)}">${esc(doc.title || doc.filename)}</button> ${doc.collection ? `<span class="chip teal">${esc(doc.collection)}</span>` : ''}${doc.active === false ? ' <span class="chip">Not used in answers</span>' : ''}</div>
              <div class="list-sub">${esc(fmtBytes(doc.sizeBytes))} · uploaded ${esc(timeAgo(doc.uploadedAt))}${doc.chunks ? ` · ${Number(doc.chunks)} passages` : ''}${doc.indexedAt ? ` · indexed ${esc(timeAgo(doc.indexedAt))}` : ''}</div>
              ${doc.error ? `<div class="notice err small" style="margin-top:6px">${esc(doc.error)}</div>` : ''}
            </div>
            <div class="list-actions">
              ${documentStatusBadge(doc)}
              <button type="button" class="btn small" data-edit-doc="${esc(doc.id)}">${icon('edit')} Edit</button>
              <button type="button" class="btn small" data-reindex-doc="${esc(doc.id)}" ${doc.indexing ? 'disabled' : ''}>${icon('refresh')} Reindex</button>
              <button type="button" class="btn small danger" data-delete-doc="${esc(doc.id)}">${icon('trash')} Delete</button>
            </div>
          </div>`).join('')}</div>`
          : `<div style="padding:26px 16px"><div class="empty" style="border:none">${icon('note')}<strong>No documents yet</strong><span>Upload notes, manuals, textbooks or PDFs to give the assistant your own knowledge.</span></div></div>`}
      </section>`
  }

  function bindDocuments() {
    container.querySelector('#doc-upload')?.addEventListener('click', async () => {
      const input = container.querySelector('#doc-file')
      const files = [...(input?.files || [])]
      const group = container.querySelector('#doc-collection').value.trim()
      if (!files.length) {
        toast('Choose a file to upload first.', 'err')
        return
      }
      uploadBusy = true
      drawPanel()
      try {
        for (const file of files) await uploadFile('/api/ai/documents', file, 'file', { collection: group })
        toast(`Uploaded ${files.length === 1 ? files[0].name : `${files.length} files`}. Indexing started.`)
        uploadBusy = false
        await reloadDocs()
      } catch (error) {
        toast(error.message, 'err')
        uploadBusy = false
        drawPanel()
      }
    })
    container.querySelector('#docs-reindex-all')?.addEventListener('click', async () => {
      try {
        const result = await api('/api/ai/documents/reindex', { method: 'POST' })
        toast(`Reindexing ${result.queued?.length || 0} document${result.queued?.length === 1 ? '' : 's'}.`)
        await reloadDocs()
      } catch (error) {
        toast(error.message, 'err')
      }
    })
    container.querySelectorAll('[data-view-doc]').forEach((button) => button.addEventListener('click', () => viewDocument(button.dataset.viewDoc)))
    container.querySelectorAll('[data-edit-doc]').forEach((button) => button.addEventListener('click', () => editDocument(button.dataset.editDoc)))
    container.querySelectorAll('[data-reindex-doc]').forEach((button) => {
      button.addEventListener('click', async () => {
        try {
          await api(`/api/ai/documents/${encodeURIComponent(button.dataset.reindexDoc)}/reindex`, { method: 'POST' })
          toast('Reindexing started.')
          await reloadDocs()
        } catch (error) {
          toast(error.message, 'err')
        }
      })
    })
    container.querySelectorAll('[data-delete-doc]').forEach((button) => {
      button.addEventListener('click', async () => {
        const doc = (docs?.documents || []).find((item) => item.id === button.dataset.deleteDoc)
        const ok = await confirmDialog({ title: 'Delete document?', message: `Delete “${doc?.filename || 'this document'}”? Its passages and vectors are removed from the knowledge base.`, confirmLabel: 'Delete', danger: true })
        if (!ok) return
        try {
          await api(`/api/ai/documents/${encodeURIComponent(button.dataset.deleteDoc)}`, { method: 'DELETE' })
          toast('Document deleted.')
          await reloadDocs()
        } catch (error) {
          toast(error.message, 'err')
        }
      })
    })
  }

  async function viewDocument(id) {
    try {
      const doc = await api(`/api/ai/documents/${encodeURIComponent(id)}/text`)
      openModal({
        title: doc.title,
        wide: true,
        body: `<pre class="log-view" tabindex="0" style="max-height:60vh;white-space:pre-wrap">${esc(doc.text)}</pre>${doc.truncated ? '<p class="small muted">Only the beginning is shown. Download the file to read all of it.</p>' : ''}`,
        actions: [{ label: 'Close', kind: 'ghost' }, { label: 'Download', kind: 'primary', close: false, onClick: () => downloadFile(`/api/ai/documents/${encodeURIComponent(id)}/file`, doc.filename).catch((error) => toast(error.message, 'err')) }],
      })
    } catch (error) {
      toast(error.message, 'err')
    }
  }

  function editDocument(id) {
    const doc = docs.documents.find((entry) => entry.id === id)
    const modal = openModal({
      title: 'Edit document',
      body: `<div class="stack-sm"><div class="field"><label for="doc-title">Title</label><input id="doc-title" maxlength="160" value="${esc(doc.title)}"></div>
        <div class="field"><label for="doc-group">Collection</label><input id="doc-group" maxlength="60" list="doc-collections" value="${esc(doc.collection || '')}"></div>
        <label class="check"><input type="checkbox" id="doc-active" ${doc.active === false ? '' : 'checked'}><span>Use this document in answers</span></label></div>`,
      actions: [{ label: 'Cancel', kind: 'ghost' }, { label: 'Save', kind: 'primary', close: false, onClick: async () => {
        const get = (selector) => modal.dialog.querySelector(selector)
        try {
          await api(`/api/ai/documents/${encodeURIComponent(id)}`, { method: 'PATCH', body: { title: get('#doc-title').value, collection: get('#doc-group').value, active: get('#doc-active').checked } })
          modal.close()
          await reloadDocs()
        } catch (error) {
          toast(error.message, 'err')
        }
      } }],
    })
  }

  async function reloadDocs() {
    const result = await safe(api('/api/ai/documents'), null)
    if (result) docs = result
    lastDocSnapshot = docSnapshot()
    if (!ctx.isActive()) return
    if (tab === 'documents') drawPanel()
    drawStatusFromDocs()
  }

  function drawStatusFromDocs() {
    // The status endpoint includes its own stats; refresh it lazily.
    safe(api('/api/ai/status'), null).then((fresh) => {
      if (fresh && ctx.isActive()) {
        status = fresh
        drawStatus()
      }
    })
  }

  // ── Shell ────────────────────────────────────────────────────────────────

  function drawPanel() {
    const panel = container.querySelector('#ai-panel')
    if (!panel) return
    if (tab === 'chat') {
      panel.innerHTML = chatHtml()
      bindChat()
    } else if (tab === 'models') {
      panel.innerHTML = modelsHtml()
      bindModels()
    } else {
      panel.innerHTML = documentsHtml()
      bindDocuments()
    }
  }

  function draw() {
    if (!ctx.isActive()) return
    container.innerHTML = `
      <div id="ai-status" class="chips mb">${statusStripHtml()}</div>
      <div class="tabs" role="tablist">
        ${TABS.map((item) => `<button class="tab${tab === item.id ? ' active' : ''}" role="tab" aria-selected="${tab === item.id}" data-tab="${item.id}" type="button">${esc(item.label)}${item.id === 'documents' ? ` <span class="muted">(${(docs?.documents || []).length})</span>` : ''}</button>`).join('')}
      </div>
      <div id="ai-panel"></div>`
    container.querySelectorAll('[data-tab]').forEach((button) => {
      button.addEventListener('click', () => {
        if (streaming) return
        tab = button.dataset.tab
        container.querySelectorAll('[data-tab]').forEach((other) => {
          other.classList.toggle('active', other === button)
          other.setAttribute('aria-selected', String(other === button))
        })
        if (tab === 'models') reloadModels()
        else if (tab === 'documents') reloadDocs()
        else drawPanel()
      })
    })
    drawPanel()
  }

  // Suggestions may need the model, so they arrive after the page is usable.
  safe(api('/api/ai/suggestions'), { suggestions: [] }).then((result) => {
    suggestions = result.suggestions
    if (ctx.isActive() && tab === 'chat' && !current && !streaming && !container.querySelector('#chat-input')?.value) drawChat()
  })
  safe(api('/api/services'), { services: [] }).then(({ services }) => {
    const app = services.find((service) => service.id === 'kiwix')
    kiwix = app ? serviceUrl(app)?.replace(/\/+$/, '') || '' : ''
  })
  if (requestedDocument) {
    viewDocument(requestedDocument)
    requestedDocument = null
  }

  async function pollUpdate() {
    if (!ctx.isActive() || streaming) return
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return
    const pulling = (modelsData?.models || []).some((model) => model.pulling) || (modelsData && !modelsData.embeddingInstalled && false)
    const indexing = (docs?.documents || []).some((doc) => doc.indexing || ['queued', 'indexing'].includes(doc.status))
    if (!pulling && !indexing) return
    if (pulling && !modelPullPending) {
      modelPullPending = true
      try {
        const fresh = await safe(api('/api/ai/models'), null)
        const freshStatus = await safe(api('/api/ai/status'), null)
        if (fresh) modelsData = fresh
        if (freshStatus) status = freshStatus
      } finally {
        modelPullPending = false
      }
      if (!ctx.isActive()) return
      drawStatus()
      if (modelSnapshot() !== lastModelSnapshot) {
        lastModelSnapshot = modelSnapshot()
        if (tab === 'models') drawPanel()
      }
    }
    if (indexing && !docRefreshPending) {
      docRefreshPending = true
      try {
        const fresh = await safe(api('/api/ai/documents'), null)
        const freshStatus = await safe(api('/api/ai/status'), null)
        if (fresh) docs = fresh
        if (freshStatus) status = freshStatus
      } finally {
        docRefreshPending = false
      }
      if (!ctx.isActive()) return
      drawStatus()
      if (docSnapshot() !== lastDocSnapshot) {
        lastDocSnapshot = docSnapshot()
        if (tab === 'documents') drawPanel()
        else if (tab === 'chat') {
          // no transcript change
        }
      }
    }
  }

  draw()
  const offTick = ctx.onTick(() => { pollUpdate() })
  return () => {
    offTick()
    streamAbort?.abort()
  }
}
