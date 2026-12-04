// Telegram: Pod writes to the person's own bot chat when an agent needs them. The token lives in
// Pod's encrypted secrets, never in plain settings or in logs; the chat is bound once, by the
// person sending /start to the bot, and never rebound on its own.

export type TgChat = { id: number; name: string }
export type TgUpdate = {
  update_id: number
  message?: { text?: string; date?: number; chat?: { id: number; type?: string; first_name?: string; last_name?: string; username?: string } }
}
export type TgApi = (token: string, method: string, params?: Record<string, unknown>) => Promise<unknown>

/** Longest text sent; Telegram's own limit is 4096 characters. */
const MAX_TEXT = 3500
const TIMEOUT_MS = 15_000

/** Calls the Bot API. Errors carry Telegram's description only: the URL holds the token. */
const fetchApi: TgApi = async (token, method, params = {}) => {
  let r: Response
  try {
    r = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (e) {
    const name = e && typeof e === 'object' && 'name' in e ? String((e as { name: unknown }).name) : ''
    throw new Error(name === 'TimeoutError' ? 'Telegram did not answer' : 'Telegram is not reachable')
  }
  const j = (await r.json().catch(() => null)) as { ok?: boolean; result?: unknown; description?: string } | null
  if (!j?.ok) throw Object.assign(new Error(j?.description || 'Telegram error ' + r.status), { status: r.status })
  return j.result
}

let api: TgApi = fetchApi
/** Calls the Bot API; tests swap it with `setTelegramApi`. */
export const tgCall: TgApi = (token, method, params) => api(token, method, params)
export function setTelegramApi(fn: TgApi | null): void {
  api = fn ?? fetchApi
}

/** The chat to bind: the latest private chat that sent /start (the t.me/<bot> Start button sends it). */
export function findStart(updates: TgUpdate[]): TgChat | null {
  for (let i = updates.length - 1; i >= 0; i--) {
    const m = updates[i].message
    if (!m?.chat || m.chat.type !== 'private' || !/^\/start\b/.test(m.text ?? '')) continue
    const c = m.chat
    const name = [c.first_name, c.last_name].filter(Boolean).join(' ') || (c.username ? '@' + c.username : String(c.id))
    return { id: c.id, name }
  }
  return null
}

/** A plain-text message (no parse mode: titles and questions are free text). */
export function alertText(head: string, title: string, body?: string): string {
  const b = (body ?? '').trim()
  const text = head + '\n' + title.trim() + (b ? '\n\n' + b : '')
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT - 1) + '…' : text
}

/** Looks like a Bot API token (`<digits>:<35 chars>`). */
export function looksLikeToken(s: string): boolean {
  return /^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(s)
}
