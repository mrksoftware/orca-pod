// Reads the choice an agent shows in its terminal (a Claude question, a permission prompt): the
// lines above it and its numbered options. Works on the raw screen lines `terminal.read` gives,
// which are wrapped at the pane's width.

export type MenuOption = { n: number; label: string; text: string; input: boolean }
export type Menu = { context: string[]; options: MenuOption[] }

const OPTION = /^\s*(?:[❯›>]\s*)?(\d{1,2})\.\s+(.*\S)\s*$/
const RULE = /^\s*─{8,}\s*$/
const DASHED = /^\s*╌{8,}\s*$/
const FOOTER = /(esc to cancel|enter to (select|confirm)|press enter|to navigate|tab to amend)/i
const FOOTER_PART = /(to select|to navigate|to cancel|to amend|to confirm|ctrl\+|·\s*esc|^\s*esc\b|^\s*enter\b|edit in vim|report unwanted prompt)/i
/** An option where you type your own answer (Claude's AskUserQuestion "Type something."). */
const INPUT = /^(type something|other)\b/i

/** Rebuilds the text of wrapped screen lines. The agents' TUIs wrap between words, and cut a word
 *  only when it is longer than a whole line (a path): such a cut is joined as is, a line whose next
 *  word would not have fitted is joined with a space, any other break is a real new line. */
export function unwrap(raw: string[], width: number): string[] {
  const out: string[] = []
  let prev = ''
  for (const l of raw) {
    const piece = l.trim()
    if (!piece) continue
    const p = prev.replace(/\s+$/, '')
    const firstWord = piece.split(/\s/)[0]
    const lastWord = p.split(/\s/).pop() ?? ''
    const room = width - (l.length - l.trimStart().length)
    if (out.length && p.length >= width - 1 && lastWord.length + firstWord.length > room) out[out.length - 1] += piece
    else if (out.length && p.length + 1 + firstWord.length > width) out[out.length - 1] += ' ' + piece
    else out.push(piece)
    prev = l
  }
  return out
}

export function parseMenu(raw: string[]): Menu | null {
  const lines = [...raw]
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
  if (!lines.length) return null
  // The hint line under the options, possibly wrapped on two lines.
  let f = -1
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 4); i--) {
    if (FOOTER.test(lines[i])) {
      f = i
      break
    }
  }
  // A screen with no hint line (Claude's "Review your answers"): the options end it and the
  // cursor sits on one of them.
  if (f < 0 && OPTION.test(lines[lines.length - 1]) && lines.slice(-12).some((l) => /^\s*❯\s*\d{1,2}\.\s/.test(l))) f = lines.length
  if (f < 0) return null
  while (f > 0 && FOOTER_PART.test(lines[f - 1]) && !OPTION.test(lines[f - 1])) f--
  const rules = lines.filter((l) => RULE.test(l)).map((l) => l.replace(/\s+$/, '').length)
  const width = rules.length ? Math.max(...rules) : Math.max(...lines.map((l) => l.replace(/\s+$/, '').length))

  // The options block, bottom-up: numbered lines, their indented continuations, rules between.
  let i = f - 1
  let seen = false
  while (i >= 0) {
    const l = lines[i]
    if (OPTION.test(l)) seen = true
    else if (!(RULE.test(l) || (/^ {3,}\S/.test(l) && !DASHED.test(l)) || !l.trim())) break
    i--
  }
  if (!seen) return null
  const options: MenuOption[] = []
  let group: string[] = []
  const close = () => {
    if (!group.length) return
    const m = OPTION.exec(group[0]) as RegExpExecArray
    const first = group[0].replace(/^(\s*)(?:[❯›>]\s*)?\d{1,2}\.\s+/, (s) => ' '.repeat(s.length))
    const text = unwrap([first, ...group.slice(1)], width)
    options.push({ n: Number(m[1]), label: text[0], text: text.join('\n'), input: INPUT.test(m[2].trim()) })
    group = []
  }
  for (let k = i + 1; k < f; k++) {
    const l = lines[k]
    if (RULE.test(l) || !l.trim()) continue
    if (OPTION.test(l)) close()
    if (OPTION.test(l) || group.length) group.push(l)
  }
  close()
  if (options.length < 2 || options.some((o, k) => o.n !== k + 1)) return null

  // What it asks, above the options: back to the rule that opens the prompt.
  let s = i
  while (s >= 0 && i - s < 16 && !RULE.test(lines[s])) s--
  const context: string[] = []
  let para: string[] = []
  for (let k = s + 1; k <= i; k++) {
    if (DASHED.test(lines[k])) {
      context.push(...unwrap(para, width))
      para = []
    } else para.push(lines[k].replace(/^(\s*)[❯›]\s*/, '$1'))
  }
  context.push(...unwrap(para, width))
  return { context, options }
}
