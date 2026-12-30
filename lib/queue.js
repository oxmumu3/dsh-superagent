// dsh-superagent queue — turns external write requests into cards without a model.
//
// External agents (MCP, scripts) append one JSON line per request to
// $DSH_HOME/taskboard-queue/requests.jsonl. The plugin watches that file and
// consumes new lines immediately: no scheduled session, no LLM call, no delay.
// Results are appended to results.jsonl so the caller can poll status.

import fs from 'node:fs'
import path from 'node:path'
import {
  createTask, addComment, moveTask, getTask, addPending, listPending,
  addVent, getVentByRequestId, externalSetChecklist, externalCheckItem,
  reportExecution,
} from './ledger.js'
import { assertAgentMayMove } from './policy.js'
import { validateWorkspacePath } from './workspace.js'

export const QUEUE_DIR = () => path.join(process.env.DSH_HOME || path.join(process.env.HOME || '', '.dsh'), 'taskboard-queue')
export const REQUESTS = () => path.join(QUEUE_DIR(), 'requests.jsonl')
export const RESULTS = () => path.join(QUEUE_DIR(), 'results.jsonl')

function readLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}

function parse(line) {
  try {
    const value = JSON.parse(line)
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

function appendResult(result) {
  const file = RESULTS()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, JSON.stringify(result) + '\n')
}

// 外部写请求的重放只读台账里那一次成功写入时存下的回执：清单条数、勾选项
// id、报告成功后的卡状态，以及第一次结果里的 at。当前卡后来被打回、改状态
// 或换版都不重新现算；没有回执的旧请求也不拿当前卡冒充原结果，只标
// receiptMissing。
function externalResult(task, request, entry, duplicate, fallbackAt) {
  const receipt = entry && typeof entry.receipt === 'object' && entry.receipt !== null
    ? entry.receipt
    : null
  const originalAt = receipt && typeof receipt.at === 'string' && receipt.at
    ? receipt.at
    : (entry && Number.isFinite(entry.at) ? new Date(entry.at).toISOString() : fallbackAt)
  const result = {
    id: request.id,
    ok: true,
    taskId: task.id,
    action: request.action,
    at: originalAt,
    duplicate,
  }
  if (receipt) {
    if (receipt.items !== undefined) result.items = receipt.items
    if (receipt.itemId !== undefined) result.itemId = receipt.itemId
    if (receipt.status !== undefined) result.status = receipt.status
  } else {
    result.receiptMissing = true
  }
  return result
}

const EVIDENCE_ACTIONS = new Set(['checklist', 'check', 'report'])

// 外部证据动作必须带 board_get 返回的当前版本。消息写清下一步怎么补救，
// 避免调用方在缺版本时又把已经写过的证据覆盖一遍。
function externalVersionProblem(action, value) {
  if (value === undefined || value === null) {
    return `${action} 需要 ifVersion：先用 board_get 读取卡当前版本，成功后重新读取再写下一笔`
  }
  if (!Number.isInteger(value) || value < 0) {
    return `${action} 的 ifVersion 必须是非负整数（收到 ${String(value)}）`
  }
  return null
}

// Apply one request to the ledger. Returns the result record.
export function applyRequest(request, options = {}) {
  const at = new Date().toISOString()
  const { id, action, payload = {} } = request
  try {
    if (action === 'create') {
      const hasWorkspace = payload.workspacePath !== undefined
        && payload.workspacePath !== null
        && String(payload.workspacePath).trim() !== ''
      const workspacePath = hasWorkspace ? validateWorkspacePath(payload.workspacePath) : null
      const later = payload.later === true
      let queue
      if (!later && payload.queue !== false) {
        if (payload.queue === true) queue = { auto: true, by: 'mcp' }
        else if (payload.queue && typeof payload.queue === 'object' && payload.queue.auto === true) {
          queue = { ...payload.queue, by: payload.queue.by ?? 'mcp' }
        }
      }
      const task = createTask({
        title: payload.title,
        description: payload.description,
        prompt: payload.prompt,
        workspaceId: payload.workspaceId,
        workspacePath,
        ...(later ? { status: 'backlog' } : {}),
        ...(queue ? { queue } : {}),
        urgency: payload.urgency,
        checklist: payload.checklist,
        by: 'mcp',
      })
      return { id, ok: true, taskId: task.id, action, at }
    }
    if (action === 'comment') {
      const task = addComment(String(payload.id), String(payload.body), { author: 'mcp' })
      // S1：外部写队列进来的留言，也送到正在做这件事的会话。
      try {
        options.onComment?.(task, String(payload.body ?? ''))
      } catch {
        // 送不到不影响落卡；留言已在台账里。
      }
      return { id, ok: true, taskId: task.id, action, at }
    }
    if (action === 'move') {
      const current = getTask(String(payload.id))
      assertAgentMayMove(String(payload.status))
      const task = moveTask(String(payload.id), String(payload.status), { ifVersion: current.version })
      return { id, ok: true, taskId: task.id, action, at }
    }
    if (action === 'checklist') {
      const current = getTask(String(payload.id))
      const prior = current.mcpRequests?.[id] ?? null
      // 已完成 ID 先于版本判断：成功后卡被改版或打回，重放仍回原回执。
      if (prior) return externalResult(current, request, prior, true, at)
      const versionProblem = externalVersionProblem(action, payload.ifVersion)
      if (versionProblem) return { id, ok: false, error: versionProblem, action, at }
      const updated = externalSetChecklist(String(payload.id), payload.items, {
        requestId: id, ifVersion: payload.ifVersion, resultAt: at,
      })
      return externalResult(updated, request, updated.mcpRequests?.[id], false, at)
    }
    if (action === 'check') {
      const current = getTask(String(payload.id))
      const prior = current.mcpRequests?.[id] ?? null
      if (prior) return externalResult(current, request, prior, true, at)
      const versionProblem = externalVersionProblem(action, payload.ifVersion)
      if (versionProblem) return { id, ok: false, error: versionProblem, action, at }
      let itemId = String(payload.itemId ?? '').trim()
      if (!itemId && Number.isInteger(payload.index)) itemId = String(current.checklist?.[payload.index]?.id ?? '')
      if (!itemId) return { id, ok: false, error: 'check 需要 itemId 或 index', action, at }
      const updated = externalCheckItem(String(payload.id), itemId, {
        requestId: id, ifVersion: payload.ifVersion, note: payload.note,
        evidence: payload.evidence, resultAt: at,
      })
      return externalResult(updated, request, updated.mcpRequests?.[id], false, at)
    }
    if (action === 'report') {
      const current = getTask(String(payload.id))
      const prior = current.mcpRequests?.[id] ?? null
      if (prior) return externalResult(current, request, prior, true, at)
      const versionProblem = externalVersionProblem(action, payload.ifVersion)
      if (versionProblem) return { id, ok: false, error: versionProblem, action, at }
      const updated = reportExecution(String(payload.id), payload, {
        ifVersion: payload.ifVersion,
        external: true, requestId: id, by: 'mcp', resultAt: at,
      })
      return externalResult(updated, request, updated.mcpRequests?.[id], false, at)
    }
    // C：外部队列恢复普通 pending。同一请求 id 重放时返回原来的那一行，
    // 不因为宿主重开或结果写入失败而产生第二份。
    if (action === 'pending') {
      const text = String(payload.text ?? '').trim()
      if (!text) return { id, ok: false, error: 'pending 需要 text', action, at }
      if (text.startsWith('[Vent]')) {
        const ventText = text.slice('[Vent]'.length).trim()
        if (!ventText) return { id, ok: false, error: '吐槽不能是空的', action, at }
        const existing = getVentByRequestId(id)
        if (existing) return { id, ok: true, ventId: existing.id, duplicate: true, action, at }
        const vent = addVent({
          text: ventText,
          workspacePath: payload.workspacePath ?? null,
          taskId: payload.taskId ?? null,
          by: 'mcp',
          requestId: id,
        })
        return { id, ok: true, ventId: vent.id, action, at }
      }
      const prior = listPending().pending.find(row => row.requestId === id)
      if (prior) return { id, ok: true, pendingId: prior.id, duplicate: true, action, at }
      const row = addPending({
        text,
        title: payload.title,
        sessionId: payload.sessionId,
        workspaceId: payload.workspaceId,
        workspacePath: payload.workspacePath,
        suggestedTaskId: payload.suggestedTaskId,
        by: 'mcp',
        requestId: id,
      })
      return { id, ok: true, pendingId: row.id, action, at }
    }
    return { id, ok: false, error: `unknown action: ${action}`, action, at }
  } catch (error) {
    if (error && error.name === 'VersionConflict') {
      return {
        id,
        ok: false,
        error: `ifVersion 已过期（version conflict）：卡当前版本 ${error.actual}，传入 ${error.expected}；先 board_get 重新读取`,
        action,
        at,
      }
    }
    return { id, ok: false, error: error instanceof Error ? error.message : String(error), action, at }
  }
}

// Consume every request not present in results.jsonl. Returns applied records.
export function consumeQueue(options = {}) {
  const requests = readLines(REQUESTS()).map(parse).filter(Boolean)
  if (!requests.length) return []
  const done = new Set(readLines(RESULTS()).map(parse)
    .filter(r => r && (r.ok || ['checklist', 'check', 'report'].includes(r.action)))
    .map(r => r.id))
  const applied = []
  for (const request of requests) {
    // 同一批里同一个请求 id 只消费一次：第一条写台账并留回执，后面的
    // 重复行直接跳过，不再追加第二条结果。
    if (done.has(request.id)) continue
    const result = applyRequest(request, options)
    appendResult(result)
    applied.push(result)
    done.add(request.id)
  }
  return applied
}

// Watch the queue directory; calls onApplied(results) after each batch.
export function watchQueue(onApplied, options = {}) {
  const dir = QUEUE_DIR()
  fs.mkdirSync(dir, { recursive: true })
  // Consume anything that arrived while the host was down.
  const initial = consumeQueue(options)
  if (initial.length) onApplied(initial)
  let timer, watcher, polling, closed
  const file = REQUESTS()
  const schedule = () => {
    if (closed) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      try {
        const applied = consumeQueue(options)
        if (applied.length) onApplied(applied)
      } catch {
        // A malformed queue line must never break the watcher.
      }
    }, 50)
  }
  // A directory watch may fail asynchronously, even after it was created.
  // Poll just the request file and recheck the transition window once.
  function fallback() {
    if (closed || polling) return
    watcher?.close()
    watcher = undefined
    fs.watchFile(file, { interval: 1000, persistent: false }, schedule)
    polling = true
    schedule()
  }
  try {
    watcher = fs.watch(dir, (_event, name) => {
      if (!name || name === 'requests.jsonl') schedule()
    })
    watcher.on('error', fallback)
  } catch {
    fallback()
  }
  return () => {
    if (closed) return
    closed = true
    clearTimeout(timer)
    watcher?.close()
    if (polling) fs.unwatchFile(file, schedule)
  }
}
