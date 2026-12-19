#!/usr/bin/env node
/**
 * Standalone bridge for DSH on wear — no DSH required.
 *
 * Runs the same HTTP protocol the watch already speaks (pairing code, sessions,
 * approvals, questions, say/stop) but sessions and messages are written by any
 * agent on this machine through the small CLI below. That makes the watch
 * usable from Doubao's cloud computer, Qwen Go, or anything with a shell.
 *
 *   node lib/standalone.js serve            start the bridge, print URL + code
 *   node lib/standalone.js start            same, in the background
 *   node lib/standalone.js pair             print URL + a fresh code
 *   node lib/standalone.js report "text"    report progress to the watch
 *   node lib/standalone.js done             mark the current task finished
 *   node lib/standalone.js confirm "cmd"    ask the watch to allow a command
 *   node lib/standalone.js ask "question"   ask the watch a question
 *   node lib/standalone.js inbox            read what the watch said / stopped
 *   node lib/standalone.js wait [seconds]   block until the watch says something
 *   node lib/standalone.js new [title]      create a session
 *   node lib/standalone.js status           sessions, pending, devices
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const VERSION = '0.4.0'
const PROTOCOL = 1
const PAIR_TTL_MS = 10 * 60 * 1000
const PAIR_MAX_ATTEMPTS = 5
const PORT = Number(process.env.WATCH_PORT || 8787)
const HOST = process.env.WATCH_HOST || '0.0.0.0'
const NAME = process.env.WATCH_NAME || os.hostname()
const STATE_DIR = process.env.WATCH_STATE_DIR || path.join(os.homedir(), '.dsh-watch-bridge')
const STATE_FILE = path.join(STATE_DIR, 'standalone.json')
const UPLOAD_DIR = path.join(STATE_DIR, 'uploads')
const SELF = fileURLToPath(import.meta.url)
const STARTED_AT = Date.now()

// ------------------------------------------------------------------ state

function blank() {
  return { devices: [], sessions: [], code: null, inbox: [], seq: 0 }
}

function loadState() {
  try {
    return { ...blank(), ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }
  } catch {
    return blank()
  }
}

let db = loadState()
let pending = []

function save() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    fs.writeFileSync(STATE_FILE, JSON.stringify(db, null, 2), { mode: 0o600 })
  } catch (err) {
    console.error('存状态失败:', err.message)
  }
}

function clampText(value, max) {
  const text = String(value ?? '').replace(/\u0000/g, '').trim()
  return text.length > max ? text.slice(0, max) : text
}

function now() {
  return Date.now()
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

function randomToken() {
  return crypto.randomBytes(24).toString('hex')
}

function newCode() {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0')
  db.code = { code, expiresAt: now() + PAIR_TTL_MS, attempts: 0 }
  save()
  return db.code
}

function currentCode() {
  if (!db.code || now() > db.code.expiresAt - 2 * 60 * 1000) return newCode()
  return db.code
}

function authDevice(req) {
  const header = String(req.headers.authorization || '')
  const match = /^Bearer\s+(\S+)$/i.exec(header)
  if (!match) return undefined
  const hash = sha256(match[1])
  return db.devices.find((device) => !device.revoked && device.tokenHash === hash)
}

function isLocal(req) {
  const addr = String(req.socket?.remoteAddress || '')
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

// --------------------------------------------------------------- sessions

function findSession(id) {
  return db.sessions.find((item) => item.id === String(id ?? ''))
}

function createSession(title) {
  const session = {
    id: 's' + now().toString(36) + crypto.randomBytes(3).toString('hex'),
    title: clampText(title, 80) || '云电脑任务',
    at: now(),
    running: true,
    auto: false,
    archived: false,
    activity: '',
    thinking: '',
    messages: [],
    tools: [],
    model: clampText(process.env.WATCH_MODEL || '', 80),
  }
  db.sessions.unshift(session)
  if (db.sessions.length > 60) db.sessions.length = 60
  save()
  return session
}

/** The session the agent is reporting to: --session, else the newest one. */
function currentSession(id) {
  if (id) return findSession(id) || createSession('')
  return db.sessions.find((item) => !item.archived) || createSession('')
}

function addMessage(session, role, text) {
  session.messages.push({ role, text: clampText(text, 4000), at: now() })
  if (session.messages.length > 200) session.messages = session.messages.slice(-200)
  session.at = now()
}

function pushInbox(kind, session, text) {
  db.seq += 1
  db.inbox.push({ seq: db.seq, kind, session: session?.id || '', sessionTitle: session?.title || '', text: clampText(text, 2000), at: now(), read: false })
  if (db.inbox.length > 200) db.inbox = db.inbox.slice(-200)
  save()
}

function pendingFor(sessionId) {
  return pending.filter((entry) => entry.sessionId === sessionId && !entry.settled)
}

function publicPending(entry) {
  if (entry.kind === 'approval') {
    return { kind: 'approval', id: entry.id, session: entry.sessionId, tool: entry.tool, reason: entry.reason, command: entry.command, at: entry.at }
  }
  return { kind: 'question', id: entry.id, session: entry.sessionId, questions: entry.questions, at: entry.at }
}

function statePayload(url) {
  const sessions = db.sessions.map((session) => ({
    id: session.id,
    title: session.title || session.id.slice(0, 8),
    running: session.running === true,
    live: true,
    pending: pendingFor(session.id).length,
    archived: session.archived === true,
    createdAt: session.at,
    cwd: process.cwd(),
  }))
  sessions.sort((a, b) => Number(a.archived) - Number(b.archived) || (b.pending - a.pending) || (Number(b.running) - Number(a.running)) || b.createdAt - a.createdAt)

  const limit = Math.max(1, Math.min(30, Number(url.searchParams.get('limit') ?? 8) || 8))
  const wanted = url.searchParams.get('session') ?? ''
  const target = wanted !== '' ? wanted : (sessions.find((row) => row.pending > 0)?.id || sessions.find((row) => row.running)?.id || sessions[0]?.id)
  let session = null
  if (target) {
    const row = db.sessions.find((item) => item.id === target)
    const messages = (row?.messages || []).slice(-limit).map((message) => ({ role: message.role, text: message.text, at: message.at }))
    const blocks = messages.map((message) => ({ kind: 'msg', role: message.role, text: message.text }))
    if (row?.running && row.activity) blocks.push({ kind: 'process', running: true, toolCount: 0, items: [{ kind: 'think', text: row.activity }] })
    session = {
      id: target,
      title: row?.title || target.slice(0, 8),
      auto: row?.auto === true,
      running: row?.running === true,
      live: row !== undefined,
      activity: row?.activity || '',
      thinking: row?.thinking || '',
      timeline: [],
      blocks,
      tools: row?.tools || [],
      files: [],
      images: [],
      policy: 'ask',
      messages,
      pending: pendingFor(target).map(publicPending),
    }
  }
  return {
    ok: true,
    protocol: PROTOCOL,
    version: VERSION,
    server: { name: NAME, host: os.hostname() },
    now: now(),
    sessions,
    session,
  }
}

function addPending(kind, session, fields) {
  const entry = { kind, id: crypto.randomUUID(), sessionId: session.id, at: now(), settled: false, result: undefined, ...fields }
  pending.push(entry)
  return entry
}

function settle(id, result) {
  const entry = pending.find((item) => item.id === String(id ?? ''))
  if (!entry || entry.settled) return undefined
  entry.settled = true
  entry.result = result
  return entry
}

// ------------------------------------------------------------------- http

function json(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload))
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store' })
  res.end(body)
}

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

function addresses() {
  const out = []
  for (const list of Object.values(os.networkInterfaces())) {
    for (const entry of list || []) {
      if (entry.family === 'IPv4' && !entry.internal) out.push(entry.address)
    }
  }
  return out
}

function page() {
  const hosts = addresses().map((address) => `http://${address}:${PORT}`).join('<br>')
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DSH on wear — 独立桥接</title>
<style>body{font:15px/1.6 system-ui,sans-serif;max-width:600px;margin:24px auto;padding:0 16px;color:#eee;background:#12161b}
code,pre{background:#1e252e;padding:2px 6px;border-radius:4px}pre{padding:10px;overflow:auto}h1{font-size:20px}
.muted{color:#8b98ab}</style>
<h1>DSH on wear — 独立桥接</h1>
<p class="muted">这个服务不依赖 DSH，任何有终端的 AI（豆包云电脑、千问 Go、本机）都能用它把进度和审批送到手表。</p>
<p><b>手表上填的地址：</b><br>${hosts || '（没有局域网地址）'}</p>
<p>配对码不显示在网页上。在这台机器的终端里运行：<br><code>node lib/standalone.js pair</code></p>
<p><b>手表 App：</b><a href="/dsh-watch.apk" style="color:#a8c7fa">下载 dsh-watch.apk</a></p>
<pre>node lib/standalone.js report "正在下载依赖"
node lib/standalone.js confirm "rm -rf build" --reason "清理构建目录"
node lib/standalone.js ask "要跑哪个测试？" --options "全量,单测"
node lib/standalone.js inbox</pre>
<p class="muted">v${VERSION} · ${NAME}</p>`
}

async function handle(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const route = `${req.method} ${url.pathname}`
  try {
    if (route === 'GET /' || route === 'GET /index.html') {
      res.writeHead(302, { location: '/watch' })
      res.end()
      return
    }
    if (route === 'GET /watch') {
      const body = Buffer.from(page())
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(body)
      return
    }
    if (route === 'GET /dsh-watch.apk') {
      const apk = path.join(path.dirname(SELF), '..', 'dist', 'dsh-watch.apk')
      if (!fs.existsSync(apk)) {
        json(res, 404, { ok: false, error: '没有 apk' })
        return
      }
      const data = fs.readFileSync(apk)
      res.writeHead(200, { 'content-type': 'application/vnd.android.package-archive', 'content-length': data.length })
      res.end(data)
      return
    }
    if (route === 'GET /health') {
      json(res, 200, { ok: true, version: VERSION, devices: db.devices.filter((d) => !d.revoked).length, startedAt: STARTED_AT, codeExpiresAt: db.code?.expiresAt ?? 0 })
      return
    }
    if (route === 'GET /api/hello') {
      json(res, 200, { ok: true, protocol: PROTOCOL, version: VERSION, server: { name: NAME }, paired: db.devices.some((d) => !d.revoked) })
      return
    }
    if (route === 'POST /api/pair') {
      const body = await readBody(req)
      const state = currentCode()
      if (body.code !== undefined && String(body.code) !== state.code) {
        state.attempts += 1
        if (state.attempts >= PAIR_MAX_ATTEMPTS) newCode()
        save()
        json(res, 403, { ok: false, error: '配对码不对' })
        return
      }
      const token = randomToken()
      const claimed = clampText(body.id, 40)
      const existing = claimed === '' ? undefined : db.devices.find((d) => d.id === claimed)
      let device
      if (existing !== undefined) {
        existing.tokenHash = sha256(token)
        existing.name = clampText(body.name, 40) || existing.name
        existing.lastSeen = now()
        existing.revoked = false
        device = existing
      } else {
        device = { id: claimed !== '' ? claimed : crypto.randomUUID().slice(0, 8), name: clampText(body.name, 40) || 'watch', tokenHash: sha256(token), createdAt: now(), lastSeen: now() }
        db.devices.push(device)
      }
      save()
      db.code = null
      newCode()
      json(res, 200, { ok: true, token, deviceId: device.id, server: { name: NAME, version: VERSION }, protocol: PROTOCOL })
      return
    }

    if (route === 'POST /api/devices/revoke') {
      if (!isLocal(req) && authDevice(req) === undefined) {
        json(res, 403, { ok: false, error: 'unauthorized' })
        return
      }
      const body = await readBody(req)
      const before = db.devices.length
      db.devices = db.devices.filter((device) => device.id !== String(body.id ?? ''))
      save()
      json(res, 200, { ok: true, removed: before - db.devices.length })
      return
    }

    // ---- local admin routes for the on-machine agent CLI ----
    if (url.pathname.startsWith('/local/')) {
      if (!isLocal(req)) {
        json(res, 403, { ok: false, error: 'localhost only' })
        return
      }
      if (route === 'GET /local/info') {
        const code = currentCode()
        json(res, 200, { ok: true, port: PORT, addresses: addresses(), code: code.code, expiresAt: code.expiresAt, name: NAME, version: VERSION })
        return
      }
      if (route === 'POST /local/code') {
        const code = newCode()
        json(res, 200, { ok: true, code: code.code, expiresAt: code.expiresAt })
        return
      }
      if (route === 'POST /local/report') {
        const body = await readBody(req)
        const session = currentSession(body.session)
        const text = clampText(body.text, 4000)
        if (text !== '') addMessage(session, 'a', text)
        if (body.running === true) session.running = true
        if (body.running === false) session.running = false
        if (body.title) session.title = clampText(body.title, 80)
        if (body.activity !== undefined) session.activity = clampText(body.activity, 200)
        save()
        json(res, 200, { ok: true, session: session.id, title: session.title })
        return
      }
      if (route === 'POST /local/done') {
        const body = await readBody(req)
        const session = currentSession(body.session)
        session.running = false
        session.activity = ''
        if (body.text) addMessage(session, 'a', body.text)
        save()
        json(res, 200, { ok: true, session: session.id })
        return
      }
      if (route === 'POST /local/new') {
        const body = await readBody(req)
        const session = createSession(clampText(body.title, 80))
        json(res, 200, { ok: true, session: session.id, title: session.title })
        return
      }
      if (route === 'POST /local/title') {
        const body = await readBody(req)
        const session = currentSession(body.session)
        session.title = clampText(body.title, 80) || session.title
        save()
        json(res, 200, { ok: true, session: session.id, title: session.title })
        return
      }
      if (route === 'POST /local/approval') {
        const body = await readBody(req)
        const session = currentSession(body.session)
        const entry = addPending('approval', session, {
          tool: clampText(body.tool || '命令', 80),
          reason: clampText(body.reason, 300),
          command: clampText(body.command, 1000),
        })
        if (session.auto) {
          settle(entry.id, { allow: true })
          json(res, 200, { ok: true, id: entry.id, allow: true, auto: true })
          return
        }
        json(res, 200, { ok: true, id: entry.id })
        return
      }
      if (route === 'POST /local/ask') {
        const body = await readBody(req)
        const session = currentSession(body.session)
        const options = Array.isArray(body.options) ? body.options : []
        const entry = addPending('question', session, {
          questions: [{
            id: 'q1',
            question: clampText(body.question, 300),
            detail: clampText(body.detail, 300),
            options: options.map((label) => ({ label: clampText(label, 60), description: '' })),
            multiSelect: body.multi === true,
          }],
        })
        json(res, 200, { ok: true, id: entry.id })
        return
      }
      if (route === 'GET /local/pending') {
        const id = url.searchParams.get('id') || ''
        const wait = Math.max(0, Math.min(300, Number(url.searchParams.get('wait') ?? 30) || 0))
        const deadline = now() + wait * 1000
        let entry = pending.find((item) => item.id === id)
        while (entry && !entry.settled && now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 200))
          entry = pending.find((item) => item.id === id)
        }
        if (!entry) {
          json(res, 404, { ok: false, error: '没有这条待决' })
          return
        }
        json(res, 200, { ok: true, settled: entry.settled, result: entry.result })
        return
      }
      if (route === 'GET /local/inbox') {
        const wait = Math.max(0, Math.min(300, Number(url.searchParams.get('wait') ?? 0) || 0))
        const ack = url.searchParams.get('ack') === '1'
        const deadline = now() + wait * 1000
        let items = db.inbox.filter((item) => !item.read)
        while (items.length === 0 && now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 200))
          items = db.inbox.filter((item) => !item.read)
        }
        const seen = items.map((item) => ({ seq: item.seq, kind: item.kind, session: item.session, sessionTitle: item.sessionTitle, text: item.text, at: item.at }))
        if (ack) {
          for (const item of db.inbox) item.read = true
          save()
        }
        json(res, 200, { ok: true, items: seen })
        return
      }
      if (route === 'GET /local/status') {
        json(res, 200, {
          ok: true,
          name: NAME,
          version: VERSION,
          port: PORT,
          addresses: addresses(),
          devices: db.devices.filter((d) => !d.revoked).length,
          sessions: db.sessions.map((s) => ({ id: s.id, title: s.title, running: s.running, archived: s.archived, messages: s.messages.length, pending: pendingFor(s.id).length })),
          pending: pending.filter((p) => !p.settled).map(publicPending),
          unread: db.inbox.filter((i) => !i.read).length,
        })
        return
      }
      json(res, 404, { ok: false, error: 'unknown local route' })
      return
    }

    if (url.pathname.startsWith('/api/') && authDevice(req) === undefined) {
      json(res, 401, { ok: false, error: 'unauthorized' })
      return
    }

    if (route === 'GET /api/state') {
      json(res, 200, statePayload(url))
      return
    }
    if (route === 'GET /api/sessions') {
      json(res, 200, { ok: true, sessions: statePayload(url).sessions })
      return
    }
    if (route === 'GET /api/devices') {
      const me = authDevice(req)
      json(res, 200, { ok: true, current: me?.id, devices: db.devices.filter((d) => !d.revoked).map((d) => ({ id: d.id, name: d.name, lastSeen: d.lastSeen, current: d.id === me?.id })) })
      return
    }
    if (route === 'POST /api/approve') {
      const body = await readBody(req)
      const entry = settle(body.id, { allow: body.allow === true })
      if (!entry) {
        json(res, 404, { ok: false, error: '这条审批已经不在了' })
        return
      }
      json(res, 200, { ok: true })
      return
    }
    if (route === 'POST /api/answer') {
      const body = await readBody(req)
      const entry = settle(body.id, { answers: Array.isArray(body.answers) ? body.answers : [] })
      if (!entry) {
        json(res, 404, { ok: false, error: '这条提问已经不在了' })
        return
      }
      json(res, 200, { ok: true })
      return
    }
    if (route === 'POST /api/say') {
      const body = await readBody(req)
      const session = findSession(body.session)
      const text = clampText(body.text, 2000)
      if (!session || text === '') {
        json(res, 400, { ok: false, error: '缺少会话或内容' })
        return
      }
      addMessage(session, 'u', text)
      pushInbox('say', session, text)
      json(res, 200, { ok: true })
      return
    }
    if (route === 'POST /api/stop') {
      const body = await readBody(req)
      const session = findSession(body.session)
      if (!session) {
        json(res, 404, { ok: false, error: '没有这个会话' })
        return
      }
      session.running = false
      session.activity = ''
      save()
      pushInbox('stop', session, '')
      json(res, 200, { ok: true })
      return
    }
    if (route === 'POST /api/auto') {
      const body = await readBody(req)
      const session = findSession(body.session)
      if (!session) {
        json(res, 400, { ok: false, error: '缺少会话' })
        return
      }
      session.auto = body.on === true
      save()
      json(res, 200, { ok: true, auto: session.auto })
      return
    }
    if (route === 'POST /api/policy') {
      const body = await readBody(req)
      const session = findSession(body.session)
      if (!session) {
        json(res, 400, { ok: false, error: '缺少会话' })
        return
      }
      session.auto = body.policy === 'never'
      save()
      json(res, 200, { ok: true, policy: session.auto ? 'never' : 'ask' })
      return
    }
    if (route === 'POST /api/archive' || route === 'POST /api/unarchive') {
      const body = await readBody(req)
      const session = findSession(body.session)
      if (!session) {
        json(res, 400, { ok: false, error: '缺少会话' })
        return
      }
      session.archived = route.endsWith('/archive')
      save()
      json(res, 200, { ok: true, archived: session.archived })
      return
    }
    if (route === 'POST /api/delete') {
      const body = await readBody(req)
      const session = findSession(body.session)
      if (!session) {
        json(res, 400, { ok: false, error: '缺少会话' })
        return
      }
      db.sessions = db.sessions.filter((item) => item.id !== session.id)
      for (const entry of pending) if (entry.sessionId === session.id) entry.settled = true
      save()
      json(res, 200, { ok: true })
      return
    }
    if (route === 'POST /api/new') {
      const body = await readBody(req)
      const session = createSession(clampText(body.title, 80))
      json(res, 200, { ok: true, session: session.id })
      return
    }
    if (route === 'GET /api/models') {
      const session = findSession(url.searchParams.get('session') || '')
      const model = session?.model || clampText(process.env.WATCH_MODEL || '', 80)
      json(res, 200, {
        ok: true,
        current: model ? { provider: 'agent', model, reasoningEffort: '' } : null,
        groups: model ? [{ id: 'agent', name: '云电脑', models: [{ provider: 'agent', id: model, name: model, badge: '', description: '', efforts: [], defaultEffort: '' }] }] : [],
      })
      return
    }
    if (route === 'POST /api/model') {
      const body = await readBody(req)
      const session = findSession(body.session)
      if (!session) {
        json(res, 400, { ok: false, error: '缺少会话' })
        return
      }
      session.model = clampText(body.model, 80)
      save()
      json(res, 200, { ok: true, selected: { provider: String(body.provider || 'agent'), model: session.model } })
      return
    }
    if (route === 'POST /api/upload') {
      const body = await readBody(req, 16 << 20)
      const session = findSession(body.session)
      const data = String(body.data ?? '')
      if (!session || data === '') {
        json(res, 400, { ok: false, error: '缺少会话或文件内容' })
        return
      }
      let bytes
      try {
        bytes = Buffer.from(data, 'base64')
      } catch {
        bytes = null
      }
      if (!bytes || bytes.length === 0) {
        json(res, 400, { ok: false, error: '文件是空的' })
        return
      }
      fs.mkdirSync(UPLOAD_DIR, { recursive: true })
      const safe = String(body.name || 'upload').replace(/[^\w.\-]/g, '_').slice(-60) || 'upload'
      const saved = path.join(UPLOAD_DIR, `${now()}-${safe}`)
      fs.writeFileSync(saved, bytes, { mode: 0o600 })
      addMessage(session, 'u', `【手表上传的文件】${saved}`)
      save()
      json(res, 200, { ok: true, path: saved, bytes: bytes.length })
      return
    }
    if (route === 'GET /api/image') {
      json(res, 404, { ok: false, error: '独立桥接没有图片' })
      return
    }
    json(res, 404, { ok: false, error: 'unknown route' })
  } catch (err) {
    json(res, 500, { ok: false, error: String(err?.message ?? err).slice(0, 200) })
  }
}

function serve() {
  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => json(res, 500, { ok: false, error: String(err).slice(0, 200) }))
  })
  server.listen(PORT, HOST, () => {
    printPairing(currentCode())
    console.log('\n按 Ctrl+C 停止。')
  })
  server.on('error', (err) => {
    console.error(`监听 ${HOST}:${PORT} 失败: ${err.message}`)
    process.exit(1)
  })
  const timer = setInterval(() => {
    if (!db.code || now() > db.code.expiresAt) printPairing(newCode())
  }, 30000)
  timer.unref?.()
}

function printPairing(code) {
  console.log('\nDSH on wear — 独立桥接')
  console.log('手表上填的地址（同一个网络才能用）：')
  for (const address of addresses() || []) console.log(`  http://${address}:${PORT}`)
  console.log(`配对码：${code.code}（10 分钟内有效）`)
  console.log('\n云电脑上的 AI 可以直接运行这个目录下的命令：')
  console.log('  node lib/standalone.js report "正在跑 xxx"')
  console.log('  node lib/standalone.js confirm "rm -rf build" --reason "清理"')
  console.log('  node lib/standalone.js ask "要继续吗？" --options "继续,停"')
  console.log('  node lib/standalone.js inbox')
}

function parse(argv) {
  const flags = {}
  const rest = []
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i]
    if (item.startsWith('--')) {
      const key = item.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next
        i += 1
      } else {
        flags[key] = true
      }
    } else {
      rest.push(item)
    }
  }
  return { flags, rest }
}

function localCall(method, route, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const req = http.request({ host: '127.0.0.1', port: PORT, path: route, method, headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {} }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (res.statusCode >= 400 || data.ok === false) reject(new Error(data.error || `HTTP ${res.statusCode}`))
          else resolve(data)
        } catch {
          reject(new Error('桥接返回了看不懂的内容'))
        }
      })
    })
    req.on('error', () => reject(new Error(`连不上桥接服务 127.0.0.1:${PORT}，先在云电脑上运行 node lib/standalone.js serve`)))
    if (payload) req.write(payload)
    req.end()
  })
}

async function waitFor(id, label, seconds = 300) {
  const deadline = Date.now() + seconds * 1000
  while (Date.now() < deadline) {
    const result = await localCall('GET', `/local/pending?id=${encodeURIComponent(id)}&wait=30`)
    if (result.settled) return result.result
  }
  throw new Error(`等${label}超时（${seconds} 秒）`)
}

async function cli() {
  const { flags, rest } = parse(process.argv.slice(2))
  const command = rest[0] || 'serve'
  const text = rest.slice(1).join(' ')
  const session = flags.session ? String(flags.session) : undefined

  if (command === 'serve') {
    serve()
    return
  }
  if (command === 'start') {
    const child = spawn(process.execPath, [SELF, 'serve'], { detached: true, stdio: 'ignore' })
    child.unref()
    await new Promise((resolve) => setTimeout(resolve, 800))
    const info = await localCall('GET', '/local/info')
    console.log(`已启动：${info.addresses.map((a) => `http://${a}:${info.port}`).join('  ')}`)
    console.log(`配对码：${info.code}（10 分钟内有效）`)
    return
  }
  if (command === 'pair' || command === 'code') {
    const info = await localCall('GET', '/local/info')
    console.log('手表上填的地址：')
    for (const address of info.addresses) console.log(`  http://${address}:${info.port}`)
    console.log(`配对码：${info.code}（10 分钟内有效）`)
    return
  }
  if (command === 'report') {
    const result = await localCall('POST', '/local/report', { session, text, activity: text.slice(0, 80) ?? '' })
    console.log(`已上报 → ${result.session}（${result.title}）`)
    return
  }
  if (command === 'done') {
    const result = await localCall('POST', '/local/done', { session, text })
    console.log(`已结束 → ${result.session}`)
    return
  }
  if (command === 'new') {
    const result = await localCall('POST', '/local/new', { title: text })
    console.log(`新会话：${result.session}（${result.title}）`)
    return
  }
  if (command === 'title') {
    const result = await localCall('POST', '/local/title', { session, title: text })
    console.log(`改好了：${result.title}`)
    return
  }
  if (command === 'confirm' || command === 'approve') {
    const result = await localCall('POST', '/local/approval', {
      session,
      tool: flags.tool || '命令',
      reason: flags.reason || '',
      command: text,
    })
    if (result.auto) {
      console.log('自动通过：允许')
      return
    }
    const decision = await waitFor(result.id, '手表审批', Number(flags.seconds || 300))
    console.log(decision?.allow ? '手表：允许' : '手表：拒绝')
    process.exit(decision?.allow ? 0 : 1)
  }
  if (command === 'ask') {
    const options = flags.options ? String(flags.options).split(/[,，]/).map((item) => item.trim()).filter(Boolean) : []
    const result = await localCall('POST', '/local/ask', { session, question: text, detail: flags.detail || '', options, multi: flags.multi === true })
    const answer = await waitFor(result.id, '手表回答', Number(flags.seconds || 300))
    const list = answer?.answers || []
    for (const item of list) {
      const picked = (item.selected || []).join('、')
      console.log(picked || item.custom || '（没有选择）')
    }
    return
  }
  if (command === 'inbox') {
    const result = await localCall('GET', `/local/inbox?wait=${Number(flags.wait || 0)}&ack=1`)
    if (result.items.length === 0) console.log('（没有新消息）')
    for (const item of result.items) {
      if (item.kind === 'stop') console.log(`[停止] ${item.sessionTitle || item.session}`)
      else console.log(`[${item.sessionTitle || item.session}] ${item.text}`)
    }
    return
  }
  if (command === 'wait') {
    const seconds = Math.max(1, Math.min(300, Number(rest[1] || 60) || 60))
    const result = await localCall('GET', `/local/inbox?wait=${seconds}&ack=1`)
    if (result.items.length === 0) console.log('（没有新消息）')
    for (const item of result.items) {
      if (item.kind === 'stop') console.log(`[停止] ${item.sessionTitle || item.session}`)
      else console.log(`[${item.sessionTitle || item.session}] ${item.text}`)
    }
    return
  }
  if (command === 'status') {
    const status = await localCall('GET', '/local/status')
    console.log(`桥接 :${status.port} · ${status.name} · v${status.version} · 已配对 ${status.devices} 台 · 未读 ${status.unread}`)
    for (const session of status.sessions) console.log(`  ${session.id} ${session.title} ${session.running ? '运行中' : ''} ${session.messages} 条消息`)
    for (const item of status.pending) console.log(`  [待} ${item.kind} ${item.id}`)
    return
  }
  console.log('用法见文件开头的注释，或 node lib/standalone.js serve')
  process.exit(1)
}

cli().catch((err) => {
  console.error(err.message)
  process.exit(1)
})
