// Telegram: Pod writes to the person's own bot chat when an agent needs them. The token lives in
// Pod's encrypted secrets, never in plain settings or in logs; the chat is bound once, by the
// person sending /start to the bot, and never rebound on its own.

export type TgChat = { id: number; name: string }
export type TgMessage = {
  message_id: number
  text?: string
  date?: number
  chat?: { id: number; type?: string; first_name?: string; last_name?: string; username?: string }
  reply_to_message?: { message_id: number }
}
export type TgUpdate = {
  update_id: number
  message?: TgMessage
  callback_query?: { id: string; data?: string; from?: { id: number }; message?: TgMessage }
}
/** `timeoutMs` and `signal` for the long poll of getUpdates. */
export type TgCallOptions = { timeoutMs?: number; signal?: AbortSignal }
export type TgApi = (token: string, method: string, params?: Record<string, unknown>, opts?: TgCallOptions) => Promise<unknown>

/** Longest text sent; Telegram's own limit is 4096 characters. */
const MAX_TEXT = 3500
const TIMEOUT_MS = 15_000

/** Calls the Bot API. Errors carry Telegram's description only: the URL holds the token. */
const fetchApi: TgApi = async (token, method, params = {}, opts = {}) => {
  let r: Response
  const ctl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => ((timedOut = true), ctl.abort()), opts.timeoutMs ?? TIMEOUT_MS)
  const stop = () => ctl.abort()
  opts.signal?.addEventListener('abort', stop)
  try {
    if (opts.signal?.aborted) throw new Error('stopped')
    r = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: ctl.signal,
    })
  } catch {
    throw new Error(timedOut ? 'Telegram did not answer' : opts.signal?.aborted ? 'stopped' : 'Telegram is not reachable')
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', stop)
  }
  const j = (await r.json().catch(() => null)) as { ok?: boolean; result?: unknown; description?: string } | null
  if (!j?.ok) throw Object.assign(new Error(j?.description || 'Telegram error ' + r.status), { status: r.status })
  return j.result
}

let api: TgApi = fetchApi
/** Calls the Bot API; tests swap it with `setTelegramApi`. */
export const tgCall: TgApi = (token, method, params, opts) => api(token, method, params, opts)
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

/** Cuts a plain-text message to fit (no parse mode: titles and questions are free text). */
export function clip(text: string, max = MAX_TEXT): string {
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

/** Looks like a Bot API token (`<digits>:<35 chars>`). */
export function looksLikeToken(s: string): boolean {
  return /^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(s)
}

/** Inline buttons for a choice's options (not the type-your-own one: a reply does that). */
export function optionButtons(options: { n: number; label: string; input: boolean }[]): { text: string; callback_data: string }[][] {
  return options.filter((o) => !o.input).map((o) => [{ text: clip(o.n + '. ' + o.label, 60), callback_data: 'o:' + o.n }])
}
