// Runs src/worker.ts's activate(orca) over a mock Orca host.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { findStart, looksLikeToken, type TgUpdate } from './telegram'
import { parseMenu } from './menu'
import { claudeProjectDir, cleanLines, lastAssistantText, pendingBackground, columnFor, describeTool, detectLimit, nextCron, nextWake, parseReset, scheduleLines, tailLines, turnEnded, readActivity, readSubagents, sessionDirFor, setOrcaRunner, setTelegramApi, slug, tabTitle } from './worker'

// launches run in the background (void launch): give them time to finish, also on a busy machine
const settle = () => new Promise((r) => setTimeout(r, 150))

function host(extra: Record<string, unknown> = {}, maxParallel = 1, data: { settings?: Record<string, string | number | boolean>; secrets?: Record<string, string>; storage?: Record<string, never> } = {}) {
  let n = 0
  return mockHost({
    settings: { defaultAgent: 'claude', maxParallel, doneVisible: 6, ...data.settings },
    ...(data.secrets ? { secrets: data.secrets } : {}),
    ...(data.storage ? { storage: data.storage } : {}),
    results: {
      'project.list': { projects: [{ id: 'p1', name: 'api', kind: 'git', hostId: 'local', path: 'D:/api' }], truncated: false },
      'workspace.create': () => { n += 1; return { workspaceId: 'ws' + n, terminalId: 'term' + n } },
      'terminal.read': { lines: ['╭────╮', '│ > │', 'Leggo src/orders.ts', '? for shortcuts'], truncated: false },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true },
      'terminal.sendText': { accepted: true },
      'workspace.list': { workspaces: [], truncated: false },
      'agents.list': { agents: [] },
      ...extra,
    },
  })
}

test('maps Orca agent states to board columns', () => {
  assert.equal(columnFor('working'), 'running')
  assert.equal(columnFor('blocked'), 'waiting')
  assert.equal(columnFor('waiting'), 'waiting')
  assert.equal(columnFor('done'), 'done')
})

test('slugs titles for worktree names', () => {
  assert.equal(slug('Fix bug paginazione su lista ordini'), 'fix-bug-paginazione-lista')
  assert.equal(slug('!!!'), 'task')
})

test('recognises usage-limit messages and their reset time', () => {
  assert.equal(detectLimit('Claude usage limit reached. Your limit will reset at 3pm (Europe/Rome).'), '3pm (Europe/Rome)')
  assert.equal(detectLimit('5-hour limit reached ∙ resets 7pm'), '7pm')
  assert.equal(detectLimit("You've hit your limit · resets Nov 25 at 9am"), 'Nov 25 at 9am')
  assert.equal(detectLimit("You've hit your usage limit"), '')
  assert.equal(detectLimit('I added rate limiting to the API and the tests pass'), null)
  assert.equal(detectLimit('The lime line resets only when the goal changes'), null)
})

test('an agent stopped by the usage limit waits in Queued until it resets instead of looking done', async () => {
  const h = host({ 'terminal.read': { lines: ['Working on it', "You've hit your limit · resets 7pm"], truncated: false } }, 0)
  const w = await mountWorker(main, { host: h })
  await w.request('pod.add', { title: 'fai una cosa', targetId: 'p:p1' })
  await settle()
  // even right after launch, when an idle report is otherwise ignored
  await w.emit('agent.status.changed', { workspaceId: 'ws1', paneKey: 'a:b', terminalId: 'term1', state: 'done', receivedAt: Date.now() })
  let s = await w.request('pod.state')
  assert.equal(s.tasks[0].state, 'queued')
  assert.equal(s.tasks[0].limit, '7pm')
  assert.equal(s.tasks[0].wakeKind, 'limit')
  assert.ok(s.tasks[0].wakeAt && s.tasks[0].wakeAt > Date.now())
  // a stale "working" report from before it was parked changes nothing
  await w.emit('agent.status.changed', { workspaceId: 'ws1', paneKey: 'a:b', terminalId: 'term1', state: 'working', receivedAt: Date.now() - 5000 })
  s = await w.request('pod.state')
  assert.equal(s.tasks[0].state, 'queued')
  // working again (a new report) clears it
  await w.emit('agent.status.changed', { workspaceId: 'ws1', paneKey: 'a:b', terminalId: 'term1', state: 'working', receivedAt: Date.now() + 1000 })
  s = await w.request('pod.state')
  assert.equal(s.tasks[0].state, 'running')
  assert.equal(s.tasks[0].limit, undefined)
  await w.deactivate()
})

test("reads Claude sub-agents from a session's folder", async () => {
  const { mkdtemp, mkdir, writeFile, utimes } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  assert.equal(claudeProjectDir('C:\\Users\\me\\.orca\\bots\\pm', 'B'), join('B', 'C--Users-me--orca-bots-pm'))

  const proj = await mkdtemp(join(tmpdir(), 'pod-claude-'))
  const conv = 'conv-1'
  const subs = join(proj, conv, 'subagents')
  await mkdir(subs, { recursive: true })
  await writeFile(join(proj, conv + '.jsonl'), '{}')
  // while a sub-agent works its meta has no `finished` at all
  await writeFile(join(subs, 'agent-a.meta.json'), JSON.stringify({ description: 'Read the guide', agentType: 'web-fetch' }))
  await writeFile(join(subs, 'agent-a.jsonl'), '{}')
  await writeFile(join(subs, 'agent-b.meta.json'), JSON.stringify({ description: 'Explore repo', agentType: 'Explore', finished: true }))
  await writeFile(join(subs, 'agent-b.jsonl'), '{}')
  // unfinished but silent for an hour: crashed, not running
  await writeFile(join(subs, 'agent-c.meta.json'), JSON.stringify({ description: 'Stale', finished: false }))
  await writeFile(join(subs, 'agent-c.jsonl'), '{}')
  const old = new Date(Date.now() - 3600_000)
  await utimes(join(subs, 'agent-c.jsonl'), old, old)

  const list = await readSubagents(join(proj, conv))
  const byId = Object.fromEntries(list.map((s) => [s.id, s]))
  assert.equal(byId['agent-a'].running, true)
  assert.equal(byId['agent-a'].description, 'Read the guide')
  assert.equal(byId['agent-b'].running, false)
  assert.equal(byId['agent-c'].running, false)

  // exact by conversation id; a chat (unknown id) takes the latest session only when allowed
  assert.equal(await sessionDirFor(proj, conv, false), join(proj, conv))
  assert.equal(await sessionDirFor(proj, 'orca-chat-id', false), null)
  assert.equal(await sessionDirFor(proj, 'orca-chat-id', true), join(proj, conv))
})

test("reads what a Claude session is doing from its transcript's tail", async () => {
  const { mkdtemp, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'pod-act-'))
  const file = join(dir, 'conv.jsonl')
  const lines = [
    { type: 'user', message: { role: 'user', content: 'Fix the date picker on the settings page' } },
    // not requests: a permission denial and Orca's worker preamble
    { type: 'user', message: { role: 'user', content: 'Denied: Bash' } },
    { type: 'user', message: { role: 'user', content: 'You are working inside Orca, a multi-agent IDE.' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', name: 'Read', input: { file_path: 'C:/app/src/settings.tsx' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: '...' }] } },
    { type: 'user', isMeta: true, message: { role: 'user', content: '<system-reminder>ignored</system-reminder>' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test', description: 'Run the unit tests' } }] } },
  ]
  await writeFile(join(dir, 'conv.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  const a = await readActivity(file)
  assert.equal(a?.prompt, 'Fix the date picker on the settings page')
  assert.deepEqual(a?.act, { kind: 'plain', detail: 'Run the unit tests' })

  // a bot's mail is titled by its Subject
  const mail = join(dir, 'bot.jsonl')
  await writeFile(mail, JSON.stringify({ type: 'user', message: { role: 'user', content: '──── From: term_1 (handoff) ──── Subject: Triage the new issues\nbody' } }) + '\n')
  assert.equal((await readActivity(mail))?.prompt, 'Triage the new issues')
  // a subject that says nothing gives way to the body
  const mail2 = join(dir, 'bot2.jsonl')
  await writeFile(mail2, JSON.stringify({ type: 'user', message: { role: 'user', content: '──── From: term_1 (status) ──── Subject: Denied: Bash\nStop the timezone probe: this is the third attempt.' } }) + '\n')
  assert.equal((await readActivity(mail2))?.prompt, 'Stop the timezone probe: this is the third attempt.')

  assert.deepEqual(describeTool('Edit', { file_path: 'D:\\x\\panel.js' }), { kind: 'edit', detail: 'panel.js' })
  assert.deepEqual(describeTool('Agent', { description: 'Explore repo' }), { kind: 'agent', detail: 'Explore repo' })
  assert.equal(await readActivity(join(dir, 'missing.jsonl')), null)
})

test('computes the next run of cron expressions', () => {
  const from = new Date(2026, 10, 25, 10, 7, 30).getTime() // Wed 25 Nov 2026 10:07:30
  const at = (m: number | null) => (m === null ? null : new Date(m))
  assert.equal(at(nextCron('*/15 * * * *', from))?.getMinutes(), 15)
  const daily = at(nextCron('30 9 * * *', from))!
  assert.deepEqual([daily.getDate(), daily.getHours(), daily.getMinutes()], [26, 9, 30])
  const oneShot = at(nextCron('15 14 25 11 *', from))!
  assert.deepEqual([oneShot.getDate(), oneShot.getHours(), oneShot.getMinutes()], [25, 14, 15])
  const monday = at(nextCron('0 8 * * 1', from))!
  assert.deepEqual([monday.getDay(), monday.getDate(), monday.getHours()], [1, 30, 8])
  assert.equal(nextCron('not a cron', from), null)
})

test('finds the next wake-up of a looping or scheduled session', () => {
  const now = Date.parse('2026-11-25T10:00:00Z')
  const L = (o: unknown) => JSON.stringify(o)
  const tool = (ts: string, name: string, input: unknown) => L({ timestamp: ts, message: { content: [{ type: 'tool_use', name, input }] } })
  // a dynamic loop: 20 minutes after its last ScheduleWakeup
  let w = nextWake([tool('2026-11-25T09:55:00Z', 'ScheduleWakeup', { delaySeconds: 1200, reason: 'watch CI' })], now)
  assert.equal(w?.kind, 'loop')
  assert.equal(w?.at, Date.parse('2026-11-25T10:15:00Z'))
  // stopped loop: nothing
  w = nextWake([tool('2026-11-25T09:55:00Z', 'ScheduleWakeup', { delaySeconds: 1200 }), tool('2026-11-25T09:58:00Z', 'ScheduleWakeup', { stop: true })], now)
  assert.equal(w, null)
  // a one-shot cron job, from CronCreate's result; deleted later: nothing
  const created = L({ timestamp: '2026-11-25T09:00:00Z', toolUseResult: { id: 'job1', humanSchedule: '15 14 25 11 *', recurring: false, nextFireAt: Date.parse('2026-11-25T13:15:00Z') } })
  w = nextWake([created], now)
  assert.equal(w?.kind, 'cron')
  assert.equal(w?.at, Date.parse('2026-11-25T13:15:00Z'))
  assert.equal(nextWake([created, tool('2026-11-25T09:30:00Z', 'CronDelete', { id: 'job1' })], now), null)
  // a recurring job: the result only says "Every 30 minutes", the cron is in the CronCreate call
  const rec = [
    L({ timestamp: '2026-11-25T09:00:00Z', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'CronCreate', input: { cron: '*/30 * * * *', recurring: true } }] } }),
    L({ timestamp: '2026-11-25T09:00:01Z', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] }, toolUseResult: { id: 'job2', humanSchedule: 'Every 30 minutes', recurring: true, nextFireAt: Date.parse('2026-11-25T09:30:00Z') } }),
  ]
  w = nextWake(rec, now)
  assert.equal(w?.kind, 'cron')
  assert.ok(w && w.at >= now && w.at <= now + 30 * 60_000)
  // Claude shifts a recurring job off its cron slot: fires at :13:20 and :43:20, not :00 and :30
  const shiftedJob = [
    L({ timestamp: '2026-11-25T09:35:08Z', message: { content: [{ type: 'tool_use', id: 'tu2', name: 'CronCreate', input: { cron: '*/30 * * * *', recurring: true } }] } }),
    L({ timestamp: '2026-11-25T09:35:12Z', message: { content: [{ type: 'tool_result', tool_use_id: 'tu2', content: 'ok' }] }, toolUseResult: { id: 'job3', humanSchedule: 'Every 30 minutes', recurring: true, nextFireAt: Date.parse('2026-11-25T10:13:20Z') } }),
  ]
  assert.equal(nextWake(shiftedJob, Date.parse('2026-11-25T10:50:00Z'))?.at, Date.parse('2026-11-25T11:13:20Z'))
  assert.equal(nextWake(shiftedJob, Date.parse('2026-11-25T10:13:10Z'))?.at, Date.parse('2026-11-25T10:13:20Z'))
  assert.equal(nextWake(shiftedJob, Date.parse('2026-11-25T10:13:30Z'))?.at, Date.parse('2026-11-25T10:43:20Z'))
  // a one-shot whose time has passed has fired
  assert.equal(nextWake([created], Date.parse('2026-11-25T14:00:00Z')), null)
})

test('scheduleLines finds a cron job created far behind the tail window, and follows appends', async () => {
  const { mkdtemp, writeFile, appendFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'pod-sched-'))
  try {
    const file = join(dir, 's.jsonl')
    const now = Date.now()
    const L = (o: unknown) => JSON.stringify(o) + '\n'
    const created =
      L({ timestamp: new Date(now - 6 * 3600_000).toISOString(), message: { content: [{ type: 'tool_use', id: 'tu1', name: 'CronCreate', input: { cron: '*/30 * * * *', recurring: true } }] } }) +
      L({ timestamp: new Date(now - 6 * 3600_000).toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] }, toolUseResult: { id: 'job1', humanSchedule: 'Every 30 minutes', recurring: true, nextFireAt: now - 6 * 3600_000 + 13 * 60_000 } })
    // a long loop: far more than the 4 MB tail window of ordinary conversation after the CronCreate
    const filler = L({ type: 'user', message: { content: 'x'.repeat(100_000) } }).repeat(50)
    // the request copies Claude logs repeat the tool call: not needed, not kept
    const copy = L({ type: 'api-request-blob', body: 'CronCreate' + 'y'.repeat(1000) })
    await writeFile(file, created + filler + copy)
    assert.equal(nextWake(await tailLines(file), now), null)
    const lines = await scheduleLines(file)
    assert.equal(lines.length, 2)
    const w = nextWake(lines, now)
    assert.equal(w?.kind, 'cron')
    assert.ok(w && w.at > now && w.at <= now + 30 * 60_000)
    // only what was appended is scanned next time: the job is deleted
    await appendFile(file, L({ timestamp: new Date(now).toISOString(), message: { content: [{ type: 'tool_use', name: 'CronDelete', input: { id: 'job1' } }] } }))
    assert.equal(nextWake(await scheduleLines(file), now), null)
    // a line cut off by a write in progress is read once it is complete
    await appendFile(file, '{"timestamp":"' + new Date(now).toISOString() + '","message":{"content":[{"type":"tool_use","name":"ScheduleWakeup",')
    assert.equal(nextWake(await scheduleLines(file), now), null)
    await appendFile(file, '"input":{"delaySeconds":600}}]}}\n')
    assert.equal(nextWake(await scheduleLines(file), now)?.kind, 'loop')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a loop card follows its terminal into a new conversation, and sleeps in Queued with its next run', async () => {
  const { mkdtemp, mkdir, writeFile, rm, utimes } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const ws = await mkdtemp(join(tmpdir(), 'pod-follow-'))
  const proj = claudeProjectDir(ws)
  await mkdir(proj, { recursive: true })
  try {
    const now = Date.now()
    const L = (o: unknown) => JSON.stringify(o) + '\n'
    const iso = (t: number) => new Date(t).toISOString()
    // the first conversation of the terminal stopped long ago with a message nobody answered
    await writeFile(join(proj, 'convOld.jsonl'), L({ type: 'system', subtype: 'turn_duration' }) + L({ type: 'user', message: { content: [{ type: 'text', text: 'hi' }] } }))
    // the loop now runs in a new conversation: its cron job, a lot of work after it, a finished turn
    const body =
      L({ timestamp: iso(now - 6 * 3600_000), message: { content: [{ type: 'tool_use', id: 'tu1', name: 'CronCreate', input: { cron: '*/30 * * * *', recurring: true } }] } }) +
      L({ timestamp: iso(now - 6 * 3600_000), message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] }, toolUseResult: { id: 'job1', humanSchedule: 'Every 30 minutes', recurring: true, nextFireAt: now - 6 * 3600_000 + 13 * 60_000 } }) +
      L({ type: 'user', message: { content: 'x'.repeat(100_000) } }).repeat(50) +
      L({ type: 'assistant', message: { content: [{ type: 'text', text: 'Nothing new.' }] } }) +
      L({ type: 'system', subtype: 'turn_duration' })
    await writeFile(join(proj, 'convNew.jsonl'), body)
    const quiet = new Date(now - 120_000)
    await utimes(join(proj, 'convNew.jsonl'), quiet, quiet)

    const stuck = { id: 'tL', source: 'orca', place: 'git', title: 'Loop', agent: 'claude', projectId: 'p1', projectName: 'api', workspaceId: 'wsL', terminalId: 'termL', sessionId: 'convOld', state: 'running', since: now - 3600_000, createdAt: now - 7200_000, timeline: [{ s: 'running', at: now - 3600_000 }] }
    const h = mockHost({
      settings: { maxParallel: 0 },
      storage: { tasks: [stuck] },
      results: {
        'statusBar.update': { ok: true },
        'project.list': { projects: [], truncated: false },
        'workspace.list': { workspaces: [{ id: 'wsL', kind: 'worktree', name: 'dev', project: 'api', projectId: 'p1', path: ws, branch: 'dev', hostId: 'local', status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: now } }], truncated: false },
        // Orca still says working, now for the new conversation
        'agents.list': { agents: [{ terminalId: 'termL', title: 'Loop', agent: 'claude', state: 'working', stateStartedAt: now - 3000_000, sessionId: 'convNew' }] },
        'terminal.list': { terminals: [] },
      },
    })
    const w = await mountWorker(main, { host: h })
    await settle()
    const s = await w.request('pod.refresh')
    const t = s.tasks[0]
    assert.equal(t.sessionId, 'convNew')
    assert.equal(t.state, 'queued')
    assert.equal(t.wakeKind, 'cron')
    assert.ok(t.wakeAt && t.wakeAt > now && t.wakeAt <= now + 31 * 60_000)
    await w.deactivate()
  } finally {
    await rm(ws, { recursive: true, force: true })
    await rm(proj, { recursive: true, force: true })
  }
})

test('a card Orca still calls working goes to Done once its turn is over and nothing is scheduled', async () => {
  const { mkdtemp, mkdir, writeFile, rm, utimes } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const ws = await mkdtemp(join(tmpdir(), 'pod-stale-'))
  const proj = claudeProjectDir(ws)
  await mkdir(proj, { recursive: true })
  try {
    const now = Date.now()
    const L = (o: unknown) => JSON.stringify(o) + '\n'
    // the last answer came days ago; the session sits at its prompt with no loop or cron job
    await writeFile(
      join(proj, 'conv1.jsonl'),
      L({ type: 'user', message: { content: 'ma non dovrei far scrivere anche il logo?' } }) +
        L({ type: 'assistant', message: { content: [{ type: 'text', text: 'Ti consiglio di no.' }] } }) +
        L({ type: 'system', subtype: 'stop_hook_summary' }) +
        L({ type: 'system', subtype: 'turn_duration' }) +
        L({ type: 'artifact-autoreact-ledger', v: 1 }),
    )
    const quiet = new Date(now - 120_000)
    await utimes(join(proj, 'conv1.jsonl'), quiet, quiet)

    const since = now - 7 * 86400_000
    const stuck = { id: 'tS', source: 'orca', place: 'git', title: 'Video prompt', agent: 'claude', projectId: 'p1', projectName: 'api', workspaceId: 'wsS', terminalId: 'termS', sessionId: 'conv1', state: 'running', since, createdAt: since, timeline: [{ s: 'running', at: since }], activity: 'Writing the answer' }
    const h = mockHost({
      settings: { maxParallel: 0 },
      storage: { tasks: [stuck] },
      results: {
        'statusBar.update': { ok: true },
        'project.list': { projects: [], truncated: false },
        'workspace.list': { workspaces: [{ id: 'wsS', kind: 'worktree', name: 'dev', project: 'api', projectId: 'p1', path: ws, branch: 'dev', hostId: 'local', status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: now } }], truncated: false },
        // Orca never saw the turn end: it still reports the working state it started a week ago
        'agents.list': { agents: [{ terminalId: 'termS', title: 'Video prompt', agent: 'claude', state: 'working', stateStartedAt: since, sessionId: 'conv1' }] },
        'terminal.list': { terminals: [] },
        'terminal.read': { lines: [], truncated: false },
      },
    })
    const w = await mountWorker(main, { host: h })
    await settle()
    // a command still running in the background: the session wakes up when it ends, so it works
    const bg = L({ type: 'user', timestamp: new Date(now - 60_000).toISOString(), message: { content: [{ type: 'tool_result', content: 'Command running in background with ID: bx1' }] }, toolUseResult: { backgroundTaskId: 'bx1' } })
    const file = join(proj, 'conv1.jsonl')
    const { readFile } = await import('node:fs/promises')
    const body = await readFile(file, 'utf8')
    await writeFile(file, bg + body)
    await utimes(file, quiet, quiet)
    let t = (await w.request('pod.refresh')).tasks[0]
    assert.equal(t.state, 'running')
    // it reported finished: the turn is over and nothing waits, so it is done
    await writeFile(file, bg + body + L({ type: 'user', message: { content: '<task-notification>\n<task-id>bx1</task-id>\n<status>completed</status>\n</task-notification>' } }) + L({ type: 'assistant', message: { content: [{ type: 'text', text: 'Fatto.' }] } }) + L({ type: 'system', subtype: 'turn_duration' }))
    await utimes(file, quiet, quiet)
    t = (await w.request('pod.refresh')).tasks[0]
    assert.equal(t.state, 'done')
    assert.equal(t.activity, undefined)
    // the same stale report does not pull it back to Running
    t = (await w.request('pod.refresh')).tasks[0]
    assert.equal(t.state, 'done')
    // a background sub-agent that works again after the card went Done: it runs again, even when
    // Orca has no news (its state stayed working)
    const subs = join(proj, 'conv1', 'subagents')
    await mkdir(subs, { recursive: true })
    await writeFile(join(subs, 'agent-x.jsonl'), L({ type: 'assistant', message: { content: [{ type: 'text', text: 'Lancio i test' }] } }))
    await writeFile(join(subs, 'agent-x.meta.json'), JSON.stringify({ description: 'Build the migration', agentType: 'general-purpose' }))
    t = (await w.request('pod.refresh')).tasks[0]
    assert.equal(t.state, 'running')
    // the sub-agent finished and the turn is over: done again
    await writeFile(join(subs, 'agent-x.meta.json'), JSON.stringify({ description: 'Build the migration', agentType: 'general-purpose', finished: true }))
    t = (await w.request('pod.refresh')).tasks[0]
    assert.equal(t.state, 'done')
    // Orca reports working because of the session's sub-agents while its main agent stays done
    // since before the card went Done: the report is new, so the card runs again
    await w.emit('agent.status.changed', { workspaceId: 'wsS', paneKey: 'a:b', terminalId: 'termS', state: 'working', receivedAt: Date.now() + 1000, mainAgent: { state: 'done', stateStartedAt: now - 120_000 } })
    t = (await w.request('pod.state')).tasks[0]
    assert.equal(t.state, 'running')
    await w.deactivate()
  } finally {
    await rm(ws, { recursive: true, force: true })
    await rm(proj, { recursive: true, force: true })
  }
})

test('a card stuck in Waiting after a refused permission goes to Done, with its last reply', async () => {
  const { mkdtemp, mkdir, writeFile, rm, utimes } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const ws = await mkdtemp(join(tmpdir(), 'pod-waitstale-'))
  // the terminal cd'd into another folder: its transcript is not under the workspace's project dir
  const elsewhere = await mkdtemp(join(tmpdir(), 'pod-waitstale-cd-'))
  const proj = claudeProjectDir(elsewhere)
  await mkdir(proj, { recursive: true })
  try {
    const now = Date.now()
    const L = (o: unknown) => JSON.stringify(o) + '\n'
    await writeFile(
      join(proj, 'convW.jsonl'),
      L({ type: 'assistant', message: { content: [{ type: 'text', text: 'Riga scritta nel log.' }] } }) +
        L({ type: 'system', subtype: 'turn_duration' }) +
        L({ type: 'user', message: { content: 'chiama il tool con text Z' } }) +
        L({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__spike__spike_write', input: {} }] } }) +
        L({ type: 'user', message: { content: [{ type: 'tool_result', content: "The user doesn't want to proceed" }] } }) +
        L({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }),
    )
    const quiet = new Date(now - 120_000)
    await utimes(join(proj, 'convW.jsonl'), quiet, quiet)
    const since = now - 9 * 86400_000
    const stuck = { id: 'tW', source: 'orca', place: 'git', title: 'spike', agent: 'claude', projectId: 'p1', projectName: 'api', workspaceId: 'wsW', terminalId: 'termW', sessionId: 'convW', state: 'waiting', since, createdAt: since, timeline: [{ s: 'waiting', at: since }], question: 'reloaded (3 hooks: command.run) · ✔ Update installed', last: '✔ Update installed' }
    const h = mockHost({
      settings: { maxParallel: 0 },
      storage: { tasks: [stuck] },
      results: {
        'statusBar.update': { ok: true },
        'project.list': { projects: [], truncated: false },
        'workspace.list': { workspaces: [{ id: 'wsW', kind: 'worktree', name: 'dev', project: 'api', projectId: 'p1', path: ws, branch: 'dev', hostId: 'local', status: { state: 'permission', unread: false, terminalCount: 1, lastActivityAt: now } }], truncated: false },
        'agents.list': { agents: [{ terminalId: 'termW', title: 'spike', agent: 'claude', state: 'blocked', stateStartedAt: since, sessionId: 'convW' }] },
        'terminal.list': { terminals: [] },
        'terminal.read': { lines: ['✔ Update installed /restart to apply'], truncated: false },
      },
    })
    const w = await mountWorker(main, { host: h })
    await settle()
    let t = (await w.request('pod.refresh')).tasks[0]
    assert.equal(t.state, 'done')
    assert.equal(t.question, undefined)
    assert.equal(t.last, 'Riga scritta nel log.')
    t = (await w.request('pod.refresh')).tasks[0]
    assert.equal(t.state, 'done')
    await w.deactivate()
  } finally {
    await rm(ws, { recursive: true, force: true })
    await rm(elsewhere, { recursive: true, force: true })
    await rm(proj, { recursive: true, force: true })
  }
})

test("opening a card says which terminal it went to: its tab and place among the workspace's terminals", async () => {
  const now = Date.now()
  const card = (id: string, terminalId: string) => ({ id, source: 'orca', place: 'git', title: 'T ' + id, agent: 'claude', projectId: 'p1', projectName: 'api', workspaceId: 'wsJ', terminalId, state: 'done', since: now, createdAt: now, timeline: [{ s: 'done', at: now }], last: 'ok' })
  let focusOk = true
  const h = mockHost({
    settings: { maxParallel: 0 },
    storage: { tasks: [card('a', 'term2'), card('b', 'termGone')] },
    results: {
      'statusBar.update': { ok: true },
      'project.list': { projects: [], truncated: false },
      'workspace.list': { workspaces: [], truncated: false },
      'agents.list': { agents: [] },
      'terminal.list': { terminals: [{ id: 'term1', title: 'zsh' }, { id: 'term2', title: 'Prompt video home page' }, { id: 'term3', title: 'npm run dev' }], truncated: false },
      'terminal.focus': () => ({ focused: focusOk }),
      'workspace.open': { opened: true },
    },
  })
  const w = await mountWorker(main, { host: h })
  await settle()
  assert.deepEqual(await w.request('pod.open', { id: 'a' }), { focused: true, via: 'terminal', tab: 'Prompt video home page', index: 2, count: 3 })
  // the terminal is gone: Pod shows its workspace instead, and says so
  focusOk = false
  assert.deepEqual(await w.request('pod.open', { id: 'b' }), { focused: true, via: 'workspace' })
  await w.deactivate()
})

test('clickOpensDetail reaches the panel with the state', async () => {
  const w = await mountWorker(main, { host: mockHost({ settings: { clickOpensDetail: true }, results: { 'statusBar.update': { ok: true }, 'project.list': { projects: [], truncated: false }, 'workspace.list': { workspaces: [], truncated: false } } }) })
  assert.equal((await w.request('pod.state')).clickOpensDetail, true)
  await w.deactivate()
})

test('parseReset: the next time of day a limit message names', () => {
  const now = new Date(2026, 10, 26, 16, 40).getTime()
  assert.equal(parseReset('7pm (Europe/Rome)', now), new Date(2026, 10, 26, 19, 0).getTime())
  assert.equal(parseReset('3:30pm', now), new Date(2026, 10, 27, 15, 30).getTime())
  assert.equal(parseReset('12am', now), new Date(2026, 10, 27, 0, 0).getTime())
  assert.equal(parseReset('Nov 25 at 9am', now), undefined)
  assert.equal(parseReset('', now), undefined)
})

test('turnEnded: the last turn is over once turn_duration follows the last message', () => {
  const j = (o: unknown) => JSON.stringify(o)
  const msg = j({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } })
  const end = j({ type: 'system', subtype: 'turn_duration' })
  const noise = j({ type: 'attachment' })
  assert.equal(turnEnded([msg, end, noise]), true)
  assert.equal(turnEnded([end, msg, noise]), false)
  assert.equal(turnEnded([]), false)
  // a refused permission ends in an interruption: Claude writes no turn_duration, but the turn is over
  const ask = j({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__spike__spike_write', input: {} }] } })
  const no = j({ type: 'user', message: { content: [{ type: 'tool_result', content: "The user doesn't want to proceed" }] } })
  const stop = j({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } })
  assert.equal(turnEnded([ask, no, stop, j({ type: 'system', subtype: 'away_summary' })]), true)
  assert.equal(turnEnded([ask, no]), false)
})

test('pendingBackground: background commands launched and not yet reported finished', () => {
  const now = Date.now()
  const iso = (t: number) => new Date(t).toISOString()
  const j = (o: unknown) => JSON.stringify(o)
  const launch = (id: string, at: number) => j({ type: 'user', timestamp: iso(at), message: { content: [{ type: 'tool_result', content: 'Command running in background with ID: ' + id }] }, toolUseResult: { backgroundTaskId: id } })
  const note = (id: string, status: string) => j({ type: 'user', message: { content: '<task-notification>\n<task-id>' + id + '</task-id>\n<status>' + status + '</status>\n</task-notification>' } })
  const kill = (id: string) => j({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'TaskStop', input: { task_id: id } }] } })
  assert.deepEqual(pendingBackground([launch('b1', now - 60_000), launch('b2', now - 60_000), note('b1', 'completed')], now), ['b2'])
  assert.deepEqual(pendingBackground([launch('b3', now - 60_000), kill('b3')], now), [])
  assert.deepEqual(pendingBackground([launch('b4', now - 60_000), note('b4', 'failed')], now), [])
  // a launch from long ago with no news is a task that died with its terminal
  assert.deepEqual(pendingBackground([launch('b5', now - 13 * 3600_000)], now), [])
})

test("lastAssistantText: the session's last reply, from its transcript", () => {
  const j = (o: unknown) => JSON.stringify(o)
  const said = (text: string, side = false) => j({ type: 'assistant', isSidechain: side, message: { content: [{ type: 'text', text }] } })
  assert.equal(lastAssistantText([said('first'), said('`spike_write` chiamato.'), j({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'x' }] } }), said('sub', true)]), '`spike_write` chiamato.')
  assert.equal(lastAssistantText([j({ type: 'user', message: { content: 'hi' } })]), null)
})

test('sessionDirFor finds a conversation whose terminal moved to another folder', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const base = await mkdtemp(join(tmpdir(), 'pod-projects-'))
  try {
    const home = claudeProjectDir('/work/brain', base)
    const moved = claudeProjectDir('/work/spikes/planner', base)
    await mkdir(home, { recursive: true })
    await mkdir(moved, { recursive: true })
    await writeFile(join(moved, 'conv9.jsonl'), '{}\n')
    assert.equal(await sessionDirFor(home, 'conv9', false), join(moved, 'conv9'))
    assert.equal(await sessionDirFor(home, 'nowhere', false), null)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test("Orca automations wait in Queued for their next run; they are never launched by Pod", async () => {
  const next = Date.now() + 3600_000
  const h = host({
    'workspace.list': { workspaces: [], truncated: false },
    'automation.list': {
      automations: [
        { id: 'a1', name: 'Nightly dependency check', agent: 'claude', prompt: 'Check outdated packages', promptTruncated: false, projectId: 'p1', hostId: 'local', workspaceId: null, workspaceMode: 'new-per-run', schedule: '0 2 * * *', timezone: 'Europe/Rome', enabled: true, nextRunAt: next, lastRunAt: null, createdByThisPlugin: false },
        { id: 'a2', name: 'Off', agent: 'claude', prompt: 'x', promptTruncated: false, projectId: 'p1', hostId: 'local', workspaceId: null, workspaceMode: 'new-per-run', schedule: '0 3 * * *', timezone: 'Europe/Rome', enabled: false, nextRunAt: next, lastRunAt: null, createdByThisPlugin: false },
      ],
      truncated: false,
    },
  }, 0)
  const w = await mountWorker(main, { host: h })
  const s = await w.request('pod.refresh')
  assert.equal(s.tasks.length, 1)
  assert.equal(s.tasks[0].state, 'queued')
  assert.equal(s.tasks[0].wakeKind, 'automation')
  assert.equal(s.tasks[0].wakeAt, next)
  assert.equal(s.tasks[0].projectName, 'api')
  await settle()
  assert.equal(h.callsOf('workspace.create').length + h.callsOf('agent.launch').length, 0)
  await w.deactivate()
})

test('keeps tab titles worth showing', () => {
  assert.equal(tabTitle('✳ Licenze per il bus di integrazione'), 'Licenze per il bus di integrazione')
  assert.equal(tabTitle('⠂ Fix the flaky checkout test'), 'Fix the flaky checkout test')
  assert.equal(tabTitle('Claude Code'), undefined)
  assert.equal(tabTitle('C:\\WINDOWS\\system32\\cmd.exe'), undefined)
  assert.equal(tabTitle('pwsh'), undefined)
  assert.equal(tabTitle('PM', ['PM']), undefined)
  assert.equal(tabTitle(null), undefined)
})

test('cleans TUI chrome from terminal lines', () => {
  assert.deepEqual(cleanLines(['╭──╮', '│ > │', 'Leggo src/a.ts', '? for shortcuts', '  ']), ['Leggo src/a.ts'])
  assert.deepEqual(cleanLines(['Fatto, test verdi', 'Notes | Opus 5.5 medium (alt+p, ←/→ effort) | ctx:33%']), ['Fatto, test verdi'])
  assert.deepEqual(cleanLines(['Ti consiglio di no.', '⏵⏵ auto mode on · ⧉ index', '⏸ plan mode on (shift+tab to cycle)']), ['Ti consiglio di no.'])
})

test('queues past maxParallel and launches in a fresh worktree', async () => {
  const h = host()
  const w = await mountWorker(main, { host: h })
  await w.request('pod.add', { title: 'primo task', targetId: 'p:p1' })
  await w.request('pod.add', { title: 'secondo task', agent: 'codex', targetId: 'p:p1' })
  await settle()
  const s = await w.request('pod.state')
  assert.deepEqual(s.tasks.map((t) => t.state), ['running', 'queued'])
  assert.equal(s.tasks[0].terminalId, 'term1')
  assert.equal(s.tasks[0].title, 'Primo task')
  const create = h.callsOf('workspace.create')[0] as { projectId: string; agent: string; prompt: string; name: string }
  assert.equal(create.projectId, 'p1')
  assert.equal(create.agent, 'claude')
  assert.equal(create.prompt, 'Primo task')
  assert.ok(create.name.startsWith('pod-primo-task-'))
  assert.deepEqual(w.refusals, [])
  await w.deactivate()
})

test('follows agent status: waiting, reply, done frees a slot', async () => {
  const h = host()
  const w = await mountWorker(main, { host: h })
  await w.request('pod.add', { title: 'primo', targetId: 'p:p1' })
  await w.request('pod.add', { title: 'secondo', targetId: 'p:p1' })
  await settle()

  await w.emit('agent.status.changed', { workspaceId: 'ws1', paneKey: 'a:b', terminalId: 'term1', state: 'blocked', receivedAt: Date.now() })
  let s = await w.request('pod.state')
  assert.equal(s.tasks[0].state, 'waiting')
  assert.equal(s.tasks[0].question, 'Leggo src/orders.ts')
  assert.equal(h.callsOf('notifications.show').length, 1)

  s = await w.request('pod.reply', { id: s.tasks[0].id, text: 'procedi' })
  assert.equal(s.tasks[0].state, 'running')
  assert.deepEqual(h.callsOf('terminal.sendText')[0], { terminalId: 'term1', text: 'procedi', enter: true })

  await w.emit('agent.status.changed', { workspaceId: 'ws1', paneKey: 'a:b', terminalId: 'term1', state: 'done', receivedAt: Date.now() })
  await settle()
  s = await w.request('pod.state')
  assert.deepEqual(s.tasks.map((t) => t.state), ['done', 'running'])
  assert.equal(s.tasks[1].terminalId, 'term2')
  await w.deactivate()
})

const ORCA_WS = {
  workspaces: [
    { id: 'wsO', kind: 'worktree', name: 'feature-x', project: 'api', projectId: 'p1', path: 'D:/api-x', branch: 'feature-x', hostId: 'local', status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: Date.now() } },
    { id: 'wsOld', kind: 'worktree', name: 'old', project: 'api', projectId: 'p1', path: 'D:/api-old', branch: 'old', hostId: 'local', status: { state: 'done', unread: false, terminalCount: 1, lastActivityAt: Date.now() - 86_400_000 } },
  ],
  truncated: false,
}
const ORCA_AGENTS = (p: { workspaceId?: string }) => ({
  agents: p.workspaceId === 'wsO' ? [{ terminalId: 'termO', title: 'Sistema il login', agent: 'gemini', state: 'working', stateStartedAt: Date.now() - 5000, sessionId: 'sO' }] : [],
})

test('adopts agents started in Orca, without taking a Pod slot', async () => {
  const h = host({ 'workspace.list': ORCA_WS, 'agents.list': ORCA_AGENTS })
  const w = await mountWorker(main, { host: h })
  await settle()
  let s = await w.request('pod.state')
  assert.equal(s.tasks.length, 1)
  assert.equal(s.tasks[0].source, 'orca')
  assert.equal(s.tasks[0].title, 'Sistema il login')
  assert.equal(s.tasks[0].agent, 'gemini')
  assert.equal(s.tasks[0].state, 'running')
  assert.equal(s.tasks[0].branch, 'feature-x')
  // the old, idle workspace was not even asked for its agents
  assert.ok(!h.callsOf('agents.list').some((c) => (c as { workspaceId: string }).workspaceId === 'wsOld'))

  // maxParallel is 1, but the Orca agent does not count: Pod still launches its own task
  await w.request('pod.add', { title: 'mio task', targetId: 'p:p1' })
  await settle()
  s = await w.request('pod.state')
  assert.deepEqual(s.tasks.map((t) => [t.source, t.state]), [['orca', 'running'], ['pod', 'running']])

  // status events move the adopted card like any other
  await w.emit('agent.status.changed', { workspaceId: 'wsO', paneKey: 'x:y', terminalId: 'termO', state: 'waiting', receivedAt: Date.now() })
  s = await w.request('pod.state')
  assert.equal(s.tasks[0].state, 'waiting')
  await w.deactivate()
})

test('adopts an unknown agent on its first status event; a removed one stays off', async () => {
  let agentState = 'working'
  const h = host({
    'workspace.list': ORCA_WS,
    'agents.list': (p: { workspaceId?: string }) => (p.workspaceId === 'wsO' ? { agents: [{ terminalId: 'termO', title: 'Sistema il login', agent: 'claude', state: agentState, stateStartedAt: Date.now(), sessionId: 'sO' }] } : { agents: [] }),
  })
  const w = await mountWorker(main, { host: h, events: ['agent.status.changed', 'workspace.removed'] })
  await settle()
  let s = await w.request('pod.state')
  const id = s.tasks[0].id
  s = await w.request('pod.remove', { id })
  assert.equal(s.tasks.length, 0)

  // same activity: not re-adopted by discovery
  await w.request('pod.refresh')
  // new activity later: comes back
  await settle()
  agentState = 'blocked'
  await w.emit('agent.status.changed', { workspaceId: 'wsO', paneKey: 'x:y', terminalId: 'termO', state: 'blocked', receivedAt: Date.now() + 1000 })
  s = await w.request('pod.state')
  assert.equal(s.tasks.length, 1)
  assert.equal(s.tasks[0].state, 'waiting')
  await w.deactivate()
})

test('clears one or all completed tasks, and cleared Orca agents stay off', async () => {
  const h = host({ 'workspace.list': ORCA_WS, 'agents.list': ORCA_AGENTS }, 3)
  const w = await mountWorker(main, { host: h })
  await w.request('pod.add', { title: 'uno', targetId: 'p:p1' })
  await w.request('pod.add', { title: 'due', targetId: 'p:p1' })
  await settle()
  for (const term of ['term1', 'term2', 'termO']) {
    await w.emit('agent.status.changed', { workspaceId: null, paneKey: 'a:b', terminalId: term, state: 'working', receivedAt: Date.now() })
    await w.emit('agent.status.changed', { workspaceId: null, paneKey: 'a:b', terminalId: term, state: 'done', receivedAt: Date.now() })
  }
  let s = await w.request('pod.state')
  assert.equal(s.tasks.filter((t) => t.state === 'done').length, 3)

  s = await w.request('pod.clearDone', { ids: [s.tasks.find((t) => t.title === 'Uno')!.id] })
  assert.deepEqual(s.tasks.map((t) => t.title).sort(), ['Due', 'Sistema il login'])

  s = await w.request('pod.clearDone', {})
  assert.equal(s.tasks.length, 0)
  // the Orca agent is still listed by Orca, but discovery does not bring it back
  s = await w.request('pod.refresh')
  assert.equal(s.tasks.length, 0)
  await w.deactivate()
})

test('lists Git projects, folder projects and bots; starts a bot task in its own workspace', async () => {
  const h = host({
    'project.list': {
      projects: [
        { id: 'p1', name: 'api', kind: 'git', hostId: 'local', path: 'D:/api' },
        { id: 'p2', name: 'Notebook', kind: 'folder', hostId: 'local', path: 'D:/notebook' },
      ],
      truncated: false,
    },
    'workspace.list': {
      workspaces: [
        { id: 'p2::D:/notebook', kind: 'folder', name: 'notebook', project: 'Notebook', projectId: 'p2', path: 'D:/notebook', branch: null, hostId: 'local' },
        { id: 'folder:bot1', kind: 'folder', name: 'Junior Dev', path: 'C:/bots/junior', branch: null, hostId: null },
      ],
      truncated: false,
    },
    'agent.launch': { terminalId: 'termBot' },
  })
  const w = await mountWorker(main, { host: h })
  let s = await w.request('pod.state')
  assert.deepEqual(s.targets.map((t) => [t.kind, t.name, t.id]), [
    ['git', 'api', 'p:p1'],
    ['folder', 'Notebook', 'w:p2::D:/notebook'],
    ['bot', 'Junior Dev', 'w:folder:bot1'],
  ])

  // a folder project still starts an agent in its workspace
  await w.request('pod.add', { title: 'riordina le note', targetId: 'w:p2::D:/notebook' })
  await settle()
  assert.deepEqual(h.callsOf('agent.launch')[0], { workspaceId: 'p2::D:/notebook', agent: 'claude', prompt: 'Riordina le note' })
  assert.equal(h.callsOf('workspace.create').length, 0)
  await w.deactivate()
})

test('a bot gets the task as mail in its Home Chat, and stays running until it answers', async () => {
  const cli: string[][] = []
  let reply: { text: string; at: number } | null = null
  setOrcaRunner(async (args) => {
    cli.push(args)
    if (args[0] === 'bot' && args[1] === 'chats') return { chats: [{ id: 'homeJ', home: true, closed: false }] }
    if (args[0] === 'agent' && args[1] === 'list') return { agents: reply ? [{ orcaSessionId: 'homeJ', lastAssistantMessage: reply.text, updatedAt: reply.at }] : [] }
    return { messageId: 'm1' }
  })
  try {
    const old = Date.now() - 60_000
    const h = host({
      'workspace.list': { workspaces: [{ id: 'folder:bot1', kind: 'folder', name: 'Junior Dev', path: 'C:/bots/junior', branch: null, hostId: null }], truncated: false },
      // the Home Chat is idle since before the message
      'agents.list': { agents: [{ terminalId: null, title: 'Junior Dev', agent: 'claude', state: 'done', stateStartedAt: old, sessionId: 'homeJ' }] },
      'terminal.create': { terminalId: 'termMailbox' },
      'terminal.list': { terminals: [{ id: 'termMailbox', title: 'Pod' }], truncated: false },
    })
    const w = await mountWorker(main, { host: h })
    await w.request('pod.add', { title: 'apri la issue del grafico', targetId: 'w:folder:bot1' })
    await settle()
    let s = await w.request('pod.state')
    const t = s.tasks.find((x) => x.source === 'pod')!
    assert.equal(t.state, 'running')
    assert.equal(t.bot, 'Junior Dev')
    assert.equal(t.sessionId, 'homeJ')
    assert.equal(h.callsOf('agent.launch').length, 0, 'a bot is not launched again')
    const send = cli.find((a) => a[0] === 'orchestration')!
    // sent from Pod's own terminal in the bot's workspace: orchestration mail needs a live sender
    assert.deepEqual(send.slice(0, 10), ['orchestration', 'send', '--to', 'bot:Junior Dev', '--from', 'termMailbox', '--type', 'handoff', '--subject', 'Apri la issue del grafico'])
    assert.deepEqual(h.callsOf('terminal.create'), [{ workspaceId: 'folder:bot1', title: 'Pod' }])
    // the adopted Home Chat card was merged into the task, not shown twice
    assert.equal(s.tasks.filter((x) => x.sessionId === 'homeJ').length, 1)

    // the old idle state does not close it
    s = await w.request('pod.refresh')
    assert.equal(s.tasks.find((x) => x.id === t.id)!.state, 'running')

    // the bot picks it up, then finishes
    await w.emit('agent.status.changed', { workspaceId: 'folder:bot1', paneKey: 'p', sessionId: 'homeJ', state: 'working', receivedAt: Date.now() })
    reply = { text: 'Fatto: issue #70 aperta', at: Date.now() + 1 }
    await w.emit('agent.status.changed', { workspaceId: 'folder:bot1', paneKey: 'p', sessionId: 'homeJ', state: 'done', receivedAt: Date.now() + 1 })
    s = await w.request('pod.state')
    const done = s.tasks.find((x) => x.id === t.id)!
    assert.equal(done.state, 'done')
    assert.equal(done.last, 'Fatto: issue #70 aperta')

    // a bot so quick that no "working" was ever seen: its fresh reply is enough to close the card
    await w.request('pod.reply', { id: t.id, text: 'rispondi solo pong' })
    reply = { text: 'pong', at: Date.now() + 5 }
    await w.emit('agent.status.changed', { workspaceId: 'folder:bot1', paneKey: 'p', sessionId: 'homeJ', state: 'done', receivedAt: Date.now() + 6 })
    s = await w.request('pod.state')
    assert.equal(s.tasks.find((x) => x.id === t.id)!.state, 'done')
    assert.equal(s.tasks.find((x) => x.id === t.id)!.last, 'pong')

    // a follow-up is mail to the same chat
    await w.request('pod.reply', { id: t.id, text: 'aggiungi anche lo screenshot' })
    assert.equal(cli.filter((a) => a[0] === 'orchestration').length, 3)
    assert.equal(h.callsOf('terminal.create').length, 1, 'the mailbox terminal is reused')
    s = await w.request('pod.state')
    assert.equal(s.tasks.find((x) => x.id === t.id)!.state, 'running')
    await w.deactivate()
  } finally {
    setOrcaRunner(null)
  }
})

test('0 means no limit; the panel can change the limit and queued tasks start', async () => {
  const h = host({}, 0)
  const w = await mountWorker(main, { host: h })
  for (const title of ['a', 'b', 'c', 'd', 'e']) await w.request('pod.add', { title, targetId: 'p:p1' })
  await settle()
  let s = await w.request('pod.state')
  assert.equal(s.maxParallel, 0)
  assert.equal(s.tasks.filter((t) => t.state === 'running').length, 5)

  s = await w.request('pod.setMaxParallel', { value: 1 })
  assert.equal(s.maxParallel, 1)
  assert.equal(h.data().settings.maxParallel, 1)
  await w.deactivate()
})

test('English by default; Italian and Spanish selectable', async () => {
  const h = host()
  const w = await mountWorker(main, { host: h })
  let s = await w.request('pod.state')
  assert.equal(s.language, 'en')
  await w.request('pod.add', { title: 'one', targetId: 'p:p1' })
  await settle()
  s = await w.request('pod.state')
  assert.equal(s.tasks[0].timeline[1].note, 'starting Claude')

  s = await w.request('pod.setLanguage', { language: 'es' })
  assert.equal(s.language, 'es')
  assert.equal(h.data().settings.language, 'es')
  await w.emit('agent.status.changed', { workspaceId: 'ws1', paneKey: 'a:b', terminalId: 'term1', state: 'blocked', receivedAt: Date.now() })
  await w.request('pod.retry', { id: s.tasks[0].id }).catch(() => undefined)
  s = await w.request('pod.state')
  assert.ok(s.tasks[0].timeline.some((e) => e.note === 'reintento'))

  s = await w.request('pod.setLanguage', { language: 'xx' })
  assert.equal(s.language, 'en')
  await w.deactivate()
})

test("in a bot's workspace only its real chats are shown; stray sessions are dropped", async () => {
  setOrcaRunner(async (args) => (args[0] === 'bot' && args[1] === 'chats' ? { chats: [{ id: 'homePM', home: true, closed: false }] } : {}))
  try {
    const now = Date.now()
    const h = host({
      'workspace.list': { workspaces: [{ id: 'folder:pm', kind: 'folder', name: 'PM', path: 'C:/bots/pm', branch: null, hostId: null, status: { state: 'working', unread: false, terminalCount: 2, lastActivityAt: now } }], truncated: false },
      'agents.list': {
        agents: [
          { terminalId: null, title: 'PM', agent: 'claude', state: 'working', stateStartedAt: now, sessionId: 'homePM' },
          { terminalId: null, title: 'PM', agent: 'claude', state: 'working', stateStartedAt: now, sessionId: 'stray' },
        ],
      },
    })
    const w = await mountWorker(main, { host: h })
    await settle()
    const s = await w.request('pod.state')
    assert.deepEqual(s.tasks.map((t) => t.sessionId), ['homePM'])
    // an event from the stray session does not bring it in either
    await w.emit('agent.status.changed', { workspaceId: 'folder:pm', paneKey: 'x', sessionId: 'stray', state: 'working', receivedAt: now + 1 })
    assert.equal((await w.request('pod.state')).tasks.length, 1)
    await w.deactivate()
  } finally {
    setOrcaRunner(null)
  }
})

test("a bot's worker is tagged with the bot that started it", async () => {
  setOrcaRunner(async (args) =>
    args[0] === 'worktree' && args[1] === 'ps'
      ? {
          worktrees: [
            { worktreeId: 'repo::C:/w/pearleye', workspaceKind: 'git', bot: 'Junior Dev', identity: { key: 'wt2:local:pe' } },
            { worktreeId: 'folder:jd', workspaceKind: 'folder-workspace', bot: 'Junior Dev' },
          ],
        }
      : {}
  )
  try {
    const now = Date.now()
    const h = host({
      'workspace.list': { workspaces: [{ id: 'identity:wt2:local:pe', kind: 'worktree', name: 'pearleye', project: 'acme-web', projectId: 'p1', path: 'C:/w/pearleye', branch: 'fix', hostId: 'local', status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: now } }], truncated: false },
      'agents.list': { agents: [{ terminalId: null, title: 'IMPLEMENT issue #67', agent: 'claude', state: 'working', stateStartedAt: now, sessionId: 'w67' }] },
    })
    const w = await mountWorker(main, { host: h })
    await settle()
    const s = await w.request('pod.refresh')
    assert.equal(s.tasks.length, 1)
    assert.equal(s.tasks[0].byBot, 'Junior Dev')
    assert.equal(s.tasks[0].place, 'git')
    await w.deactivate()
  } finally {
    setOrcaRunner(null)
  }
})

test('the idle blip right after a launch does not mark the task done', async () => {
  const h = host({}, 0)
  const w = await mountWorker(main, { host: h })
  await w.request('pod.add', { title: 'fai una cosa', targetId: 'p:p1' })
  await settle()
  // Claude Code reports done for a moment after it starts, before the prompt arrives
  await w.emit('agent.status.changed', { workspaceId: 'ws1', paneKey: 'a:b', terminalId: 'term1', state: 'done', receivedAt: Date.now() })
  let s = await w.request('pod.state')
  assert.equal(s.tasks[0].state, 'running')
  await w.emit('agent.status.changed', { workspaceId: 'ws1', paneKey: 'a:b', terminalId: 'term1', state: 'working', receivedAt: Date.now() })
  await w.emit('agent.status.changed', { workspaceId: 'ws1', paneKey: 'a:b', terminalId: 'term1', state: 'done', receivedAt: Date.now() })
  s = await w.request('pod.state')
  assert.equal(s.tasks[0].state, 'done')
  await w.deactivate()
})

test('a send cut off by a restart becomes a failure to retry, never a silent resend', async () => {
  const cli: string[][] = []
  setOrcaRunner(async (args) => (cli.push(args), {}))
  try {
    const now = Date.now()
    const stuck = { id: 'tS', source: 'pod', title: 'Ciao PM', agent: 'claude', projectId: '', projectName: 'PM', launchIn: 'folder:pm', bot: 'PM', workspaceId: 'folder:pm', state: 'running', since: now, createdAt: now, timeline: [{ s: 'queued', at: now }, { s: 'running', at: now }] }
    const h = mockHost({ settings: { maxParallel: 0 }, storage: { tasks: [stuck] }, results: { 'statusBar.update': { ok: true }, 'workspace.list': { workspaces: [], truncated: false }, 'project.list': { projects: [], truncated: false }, 'agents.list': { agents: [] } } })
    const w = await mountWorker(main, { host: h })
    await settle()
    const t = (await w.request('pod.state')).tasks[0]
    assert.equal(t.state, 'waiting')
    assert.ok(t.error)
    assert.equal(cli.filter((a) => a[0] === 'orchestration').length, 0)
    await w.deactivate()
  } finally {
    setOrcaRunner(null)
  }
})

test('a failed launch waits for you and can be retried', async () => {
  let fail = true
  const h = host({
    'workspace.create': () => {
      if (fail) throw Object.assign(new Error('branch exists'), { code: 'action_failed' })
      return { workspaceId: 'ws9', terminalId: 'term9' }
    },
  })
  const w = await mountWorker(main, { host: h })
  await w.request('pod.add', { title: 'rotto', targetId: 'p:p1' })
  await settle()
  let s = await w.request('pod.state')
  assert.equal(s.tasks[0].state, 'waiting')
  assert.ok(s.tasks[0].error)
  fail = false
  await w.request('pod.retry', { id: s.tasks[0].id })
  await settle()
  s = await w.request('pod.state')
  assert.equal(s.tasks[0].state, 'running')
  assert.equal(s.tasks[0].error, undefined)
  await w.deactivate()
})

const TOKEN = '123456789:AAbbccddeeffgghhiijjkkllmmnnooppqqr'
/** A fake Bot API: records what Pod sends; `updates` is what getUpdates answers. */
function fakeTelegram(opts: { updates?: TgUpdate[]; fail?: boolean } = {}) {
  const calls: { method: string; params: Record<string, unknown> }[] = []
  // what getUpdates hands out: those at or after the offset asked for
  const queue: TgUpdate[] = [...(opts.updates ?? [])]
  let mid = 100
  setTelegramApi(async (token, method, params = {}) => {
    assert.equal(token, TOKEN)
    if (method !== 'getUpdates') calls.push({ method, params })
    if (opts.fail && method === 'sendMessage') throw new Error('Forbidden: bot was blocked by the user')
    if (method === 'getMe') return { id: 1, is_bot: true, username: 'pod_test_bot' }
    if (method === 'getUpdates') return queue.filter((u) => u.update_id >= Number(params.offset ?? 0))
    if (method === 'sendMessage') return { message_id: ++mid }
    return true
  })
  return {
    calls,
    sent: () => calls.filter((c) => c.method === 'sendMessage'),
    push: (u: TgUpdate) => queue.push(u),
  }
}
const START: TgUpdate = { update_id: 41, message: { message_id: 1, text: '/start', chat: { id: 777, type: 'private', first_name: 'Mirko' } } }

test('telegram helpers: token shape and the /start that binds a chat', () => {
  assert.equal(looksLikeToken(TOKEN), true)
  assert.equal(looksLikeToken('123:abc'), false)
  assert.equal(looksLikeToken('https://t.me/pod_test_bot'), false)
  const group: TgUpdate = { update_id: 1, message: { message_id: 2, text: '/start', chat: { id: -5, type: 'group' } } }
  const hello: TgUpdate = { update_id: 2, message: { message_id: 3, text: 'ciao', chat: { id: 9, type: 'private' } } }
  assert.equal(findStart([group, hello]), null)
  assert.deepEqual(findStart([START, group]), { id: 777, name: 'Mirko' })
})

const BOUND = { secrets: { telegramToken: TOKEN }, storage: { telegramChat: { id: 777, name: 'Mirko' } as never } }
const blocked = (state = 'blocked') => ({ workspaceId: 'ws1', paneKey: 'a:b', terminalId: 'term1', state, receivedAt: Date.now() }) as never

test('telegram: nothing is sent while no bot is connected', async () => {
  const tg = fakeTelegram({ updates: [START] })
  try {
    const w = await mountWorker(main, { host: host() })
    await w.request('pod.add', { title: 'primo', targetId: 'p:p1' })
    await settle()
    await w.emit('agent.status.changed', blocked())
    await settle()
    assert.equal(tg.calls.length, 0)
    await w.deactivate()
  } finally {
    setTelegramApi(null)
  }
})

test('telegram: an agent waiting for you is sent once to the bound chat; done only if asked', async () => {
  const tg = fakeTelegram()
  try {
    const w = await mountWorker(main, { host: host({}, 1, BOUND) })
    await w.request('pod.add', { title: 'Fix the login page', targetId: 'p:p1' })
    await settle()
    await w.emit('agent.status.changed', blocked())
    await w.emit('agent.status.changed', blocked('waiting'))
    await settle()
    assert.equal(tg.sent().length, 1)
    const m = tg.sent()[0].params
    assert.equal(m.chat_id, 777)
    assert.match(String(m.text), /^🙋 Waiting for you · Claude\n📁 api · pod-fix-login-page-\w+\n📝 Fix the login page\n\nLeggo src\/orders\.ts\n\n👉 Reply to this message to write to the agent\.$/)

    await w.request('pod.reply', { id: (await w.request('pod.state')).tasks[0].id, text: 'yes' })
    await w.emit('agent.status.changed', blocked('done'))
    await settle()
    assert.equal(tg.sent().length, 1, 'done is not sent by default')
    await w.deactivate()

    const w2 = await mountWorker(main, { host: host({}, 1, { ...BOUND, settings: { telegramEvents: 'done' } }) })
    await w2.request('pod.add', { title: 'Second', targetId: 'p:p1' })
    await settle()
    await w2.emit('agent.status.changed', blocked('working'))
    await w2.emit('agent.status.changed', blocked('done'))
    await settle()
    assert.equal(tg.sent().length, 2)
    assert.match(String(tg.sent()[1].params.text), /^✅ Done · Claude\n📁 api · pod-second-\w+\n📝 Second/)
    await w2.deactivate()
  } finally {
    setTelegramApi(null)
  }
})

test('telegram: a failing send never changes the board', async () => {
  const tg = fakeTelegram({ fail: true })
  try {
    const w = await mountWorker(main, { host: host({}, 1, BOUND) })
    await w.request('pod.add', { title: 'primo', targetId: 'p:p1' })
    await settle()
    await w.emit('agent.status.changed', blocked())
    await settle()
    assert.equal(tg.sent().length, 1)
    const s = await w.request('pod.state')
    assert.equal(s.tasks[0].state, 'waiting')
    await w.deactivate()
  } finally {
    setTelegramApi(null)
  }
})

test('telegram: connect moves the pasted token into secrets, binds the /start chat, says hello', async () => {
  const tg = fakeTelegram({ updates: [START] })
  try {
    const h = host({}, 1, { settings: { telegramToken: '  ' + TOKEN + ' ' } })
    const w = await mountWorker(main, { host: h })
    const r = await w.command('pod.telegramConnect')
    assert.equal(r, 'Telegram connected: Pod writes to Mirko')
    assert.equal(h.data().secrets.telegramToken, TOKEN)
    assert.equal(h.data().settings.telegramToken, '')
    assert.deepEqual(h.data().storage.telegramChat, { id: 777, name: 'Mirko' })
    assert.equal(tg.sent()[0].params.chat_id, 777)
    // run again: a test message to the same chat, no rebinding
    assert.equal(await w.command('pod.telegramConnect'), 'Telegram is connected to Mirko: test message sent')
    assert.equal(tg.sent().length, 2)
    assert.equal(await w.command('pod.telegramDisconnect'), 'Telegram disconnected: token and chat forgotten')
    assert.equal(h.data().secrets.telegramToken, undefined)
    await w.deactivate()
  } finally {
    setTelegramApi(null)
  }
})

test('telegram: connect explains what to do when the token is wrong or /start is missing', async () => {
  fakeTelegram()
  try {
    const bad = host({}, 1, { settings: { telegramToken: 'https://t.me/pod_test_bot' } })
    const w = await mountWorker(main, { host: bad })
    assert.match(String(await w.command('pod.telegramConnect')), /^That is not a Telegram bot token/)
    assert.equal(bad.data().settings.telegramToken, 'https://t.me/pod_test_bot', 'a wrong value stays to be fixed')
    await w.deactivate()

    const h = host({}, 1, { settings: { telegramToken: TOKEN } })
    const w2 = await mountWorker(main, { host: h })
    assert.match(String(await w2.command('pod.telegramConnect')), /open t\.me\/pod_test_bot in Telegram and press Start/)
    assert.equal(h.data().secrets.telegramToken, TOKEN)
    await w2.deactivate()
  } finally {
    setTelegramApi(null)
  }
})

// What Claude Code shows, as the plugin reads it (a 47-column pane, wrapped).
const RULE = '─'.repeat(47)
const DASH = '╌'.repeat(47)
const PERMISSION_SCREEN = ['  file', RULE, ' Bash command', ' Write current date into the scratchpad test', ' file', DASH, ' date > /private/tmp/claude-501/s/767756181882', ' /scratchpad/pod-perm-test.txt', DASH, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. Yes, and always allow access to', '      /private/tmp/claude-501/s/767756181882/s', '      cratchpad from this project', '   3. Yes, and switch to auto mode · auto mode', '      handles these prompts for you', '   4. No', ' Esc to cancel · Tab to amend']
const QUESTION_SCREEN = ['❯ TEST: ask me a color', RULE, ' ☐ Color', 'Which color do you prefer?', '❯ 1. Red', '     Warm, bold and energetic.', '  2. Green', '     Calm, natural and fresh.', '  3. Blue', '     Cool, steady and trustworthy.', '  4. Type something.', RULE, '  5. Chat about this', 'Enter to select · ↑/↓ to navigate · ctrl+g to', 'edit in Vim · Esc to cancel']

test('reads a permission prompt from a narrow screen, joining wrapped lines and cut paths', () => {
  const m = parseMenu(PERMISSION_SCREEN)
  assert.deepEqual(m?.context, ['Bash command', 'Write current date into the scratchpad test file', 'date > /private/tmp/claude-501/s/767756181882/scratchpad/pod-perm-test.txt', 'Do you want to proceed?'])
  assert.deepEqual(m?.options.map((o) => o.text), ['Yes', 'Yes, and always allow access to /private/tmp/claude-501/s/767756181882/scratchpad from this project', 'Yes, and switch to auto mode · auto mode handles these prompts for you', 'No'])
})

test("reads Claude's question with its options, descriptions and the type-your-own one", () => {
  const m = parseMenu(QUESTION_SCREEN)
  assert.deepEqual(m?.context, ['☐ Color', 'Which color do you prefer?'])
  assert.deepEqual(m?.options.map((o) => [o.n, o.label, o.input]), [[1, 'Red', false], [2, 'Green', false], [3, 'Blue', false], [4, 'Type something.', true], [5, 'Chat about this', false]])
  assert.equal(m?.options[0].text, 'Red\nWarm, bold and energetic.')
  assert.equal(parseMenu(['some output', '❯ ', '? for shortcuts']), null)
  assert.equal(parseMenu(['1. first', '2. second', 'plain text after a list']), null)
})

test('telegram: the alert names the folder and carries the question with its options', async () => {
  const tg = fakeTelegram()
  try {
    const h = host({ 'terminal.read': { lines: PERMISSION_SCREEN, truncated: false }, 'workspace.list': { workspaces: [{ id: 'ws1', kind: 'worktree', name: 'pod-x', project: 'api', projectId: 'p1', path: '/Users/me/repos/api-x', branch: 'refs/heads/pod-x', hostId: 'local' }], truncated: false } }, 1, BOUND)
    const w = await mountWorker(main, { host: h })
    await w.request('pod.add', { title: 'Write the date', targetId: 'p:p1' })
    await settle()
    await w.emit('agent.status.changed', blocked())
    await settle()
    const text = String(tg.sent()[0].params.text)
    assert.match(text, /\n {4}\/Users\/me\/repos\/api-x\n📝 Write the date\n/)
    assert.match(text, /\n\nBash command\nWrite current date into the scratchpad test file\ndate > \/private\/tmp\/claude-501\/s\/767756181882\/scratchpad\/pod-perm-test\.txt\nDo you want to proceed\?\n\n1\. Yes\n2\. Yes, and always allow access to \/private\/tmp\/claude-501\/s\/767756181882\/scratchpad from this project\n3\. .*\n4\. No\n\n👉 Tap an option\.$/)
    await w.deactivate()
  } finally {
    setTelegramApi(null)
  }
})

const now = () => Math.floor(Date.now() / 1000)
/** Polls until `cond` holds (the listener runs on its own), at most ~6 s. */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 60 && !cond(); i++) await new Promise((r) => setTimeout(r, 100))
}

test("telegram: a button picks that option on the agent's screen, and the button says so", async () => {
  const tg = fakeTelegram()
  try {
    const h = host({ 'terminal.read': { lines: QUESTION_SCREEN, truncated: false } }, 1, BOUND)
    const w = await mountWorker(main, { host: h })
    await w.request('pod.add', { title: 'Pick a color', targetId: 'p:p1' })
    await settle()
    await w.emit('agent.status.changed', blocked())
    await settle()
    const alert = tg.sent()[0]
    assert.match(String(alert.params.text), /\n1\. Red\n {4}Warm, bold and energetic\.\n2\. Green[\s\S]*\n\n👉 Tap an option, or reply to this message to type your own answer\.$/)
    const kb = (alert.params.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard
    assert.deepEqual(kb.map((r) => r[0].text), ['1. Red', '2. Green', '3. Blue', '5. Chat about this'])

    tg.push({ update_id: 50, callback_query: { id: 'cb1', data: 'o:2', from: { id: 777 }, message: { message_id: 101, chat: { id: 777 } } } })
    await until(() => tg.calls.some((c) => c.method === 'editMessageReplyMarkup'))
    assert.deepEqual(h.callsOf('terminal.sendText').at(-1), { terminalId: 'term1', text: '2', enter: false })
    assert.equal(tg.calls.find((c) => c.method === 'answerCallbackQuery')?.params.text, '✅ 2. Green')
    assert.equal(h.data().storage.telegramOffset, 51)
    const s = await w.request('pod.state')
    assert.equal(s.tasks[0].last, '› 2. Green')
    await w.deactivate()
  } finally {
    setTelegramApi(null)
  }
})

test('telegram: an old button does not answer a newer prompt; strangers are ignored', async () => {
  const tg = fakeTelegram()
  let screen = QUESTION_SCREEN
  try {
    const h = host({ 'terminal.read': () => ({ lines: screen, truncated: false }) }, 1, BOUND)
    const w = await mountWorker(main, { host: h })
    await w.request('pod.add', { title: 'Pick a color', targetId: 'p:p1' })
    await settle()
    await w.emit('agent.status.changed', blocked())
    await settle()
    // the agent moved on to a permission prompt: "1" there would approve a command
    screen = PERMISSION_SCREEN
    tg.push({ update_id: 60, callback_query: { id: 'cbX', data: 'o:1', from: { id: 999 }, message: { message_id: 101, chat: { id: 999 } } } })
    tg.push({ update_id: 61, message: { message_id: 7, date: now(), text: 'hello', chat: { id: 999, type: 'private' } } })
    tg.push({ update_id: 62, callback_query: { id: 'cb2', data: 'o:1', from: { id: 777 }, message: { message_id: 101, chat: { id: 777 } } } })
    await until(() => tg.calls.some((c) => c.method === 'answerCallbackQuery'))
    await settle()
    assert.equal(h.callsOf('terminal.sendText').length, 0)
    const answers = tg.calls.filter((c) => c.method === 'answerCallbackQuery')
    assert.deepEqual(answers.map((c) => c.params.callback_query_id), ['cb2'])
    assert.match(String(answers[0].params.text), /no longer on the agent's screen/)
    // and the prompt on screen now is sent instead
    await until(() => tg.sent().length === 2)
    assert.match(String(tg.sent()[1].params.text), /Do you want to proceed\?/)
    await w.deactivate()
  } finally {
    setTelegramApi(null)
  }
})

test("telegram: a reply types into the choice's own field, then Enter; a plain message goes to the only agent waiting", async () => {
  const tg = fakeTelegram()
  const cli: string[][] = []
  setOrcaRunner(async (args) => (cli.push(args), {}))
  let screen = QUESTION_SCREEN
  try {
    const h = host({ 'terminal.read': () => ({ lines: screen, truncated: false }) }, 1, BOUND)
    const w = await mountWorker(main, { host: h })
    await w.request('pod.add', { title: 'Pick a color', targetId: 'p:p1' })
    await settle()
    await w.emit('agent.status.changed', blocked())
    await settle()
    tg.push({ update_id: 70, message: { message_id: 8, date: now(), text: 'dark purple', chat: { id: 777, type: 'private' }, reply_to_message: { message_id: 101 } } })
    await until(() => tg.sent().length === 2)
    assert.deepEqual(h.callsOf('terminal.sendText').map((c) => (c as { text: string }).text), ['4', 'dark purple'])
    assert.deepEqual(cli.at(-1), ['terminal', 'send', '--terminal', 'term1', '--text', '', '--enter'])
    assert.equal(tg.sent()[1].params.text, '✅ Sent to Pick a color')

    // no choice on screen now; the card waits again: a plain message (not a reply) reaches it
    screen = ['Which branch should I use?', '❯ ', '? for shortcuts']
    await w.emit('agent.status.changed', blocked('waiting'))
    await settle()
    tg.push({ update_id: 71, message: { message_id: 9, date: now(), text: 'use main', chat: { id: 777, type: 'private' } } })
    await until(() => h.callsOf('terminal.sendText').length === 3)
    assert.deepEqual(h.callsOf('terminal.sendText').at(-1), { terminalId: 'term1', text: 'use main', enter: true })
    // too late (the Mac slept): not typed
    tg.push({ update_id: 72, message: { message_id: 10, date: now() - 3600, text: 'yes', chat: { id: 777, type: 'private' } } })
    await until(() => tg.sent().some((c: { params: Record<string, unknown> }) => /min late/.test(String(c.params.text))))
    assert.equal(h.callsOf('terminal.sendText').length, 3)
    await w.deactivate()
  } finally {
    setTelegramApi(null)
    setOrcaRunner(null)
  }
})
