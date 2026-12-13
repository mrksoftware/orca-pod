# Pod: an agent queue for Orca

Type or dictate a task, pick where it should run, and Pod hands it to an agent. The board shows
at a glance what is **queued**, **running**, **waiting for you** and **done**, with cards that
fly between columns as the agents work.

![Pod's board](images/cover.png)

## What it does

- **Queue tasks for agents.** Turn on **Show the new-task box** in Settings (off by default),
  then pick a target and an agent (Claude or Codex):
  - a **Git project**: Pod creates a fresh worktree `pod-<task>` and starts the agent there;
  - a **folder**: the agent starts in that folder's workspace;
  - a **bot**: the task goes to the bot's Home Chat as mail (`orca orchestration send --to bot:<name>`).
- **See every agent, not only Pod's.** Agents you start in Orca directly show up too (tagged
  `ORCA`; Pod's own are `POD`). A bot's workers are tagged with the bot that started them.
- **Know where each one runs.** Every project, folder and bot has its own colour, a chip on the
  card and a stripe on its edge; an icon tells a chat session from a CLI in a terminal.
- **Waiting for you means waiting for you.** Questions and permission prompts move a card to
  *Waiting for you* with a desktop notification. An agent stopped by its **usage limit** waits
  there too, with an hourglass and the reset time, instead of looking done.
- **See what each agent is doing now.** Cards take the agent's tab title from Orca, show the
  last request under it, and, while it runs, its latest action ("Editing panel.js", "Running the
  unit tests", "Delegating: Explore repo"), read from Claude's transcript.
- **Sub-agents.** Claude sub-agents at work show on the card ("2 sub-agents ···") and in the
  detail, each with its state.
- **Loops and schedules wait in Queued.** A Claude session that stops with a wake-up scheduled
  (`/loop`, a cron job) goes back to *Queued* with the next run and a countdown; enabled Orca
  automations wait there too, with their next run.
- **Telegram, for when you are away.** Connect your own Telegram bot and Pod writes to you there
  when an agent asks a question or a permission, a launch fails or a usage limit stops it (and, if
  you want, when one finishes). See [Telegram](#telegram).
- **Answer without leaving the board.** Ctrl+Click a card for its detail: the agent's question,
  a reply box (Enter sends, Shift+Enter for a new line), the timeline and the live terminal.
  A plain click takes you to the agent in Orca, and the card names the terminal it opened (its tab
  and place among the workspace's terminals). Settings can swap the two: click for the detail,
  Ctrl+Click for Orca.
- **Done stays compact.** The three latest done tasks keep their full card; older ones become
  small tiles, several per row.
- **Parallel limit** (none by default), set from the board's `−` / `+` or in Settings.
- **English, Italian, Spanish**, switchable from the header.
- A status bar item (`pod · 2 running · 1 waiting for you`); click it to jump to the first agent
  that waits for you.

| Dark | Light |
| --- | --- |
| ![Board, dark theme](images/board-dark.png) | ![Board, light theme](images/board-light.png) |

![Task detail](images/detail-dark.png)

## Install

From Orca's plugin directory, or:

```sh
orca plugin install mrksoftware/orca-pod
```

Pod runs code, so Orca asks you to approve what it may do: read your projects, workspaces,
terminals and automations; create worktrees and start agents; type your replies into an agent's
terminal; open workspaces and terminals; show notifications; keep its own storage, settings and
encrypted secrets (the Telegram bot token).
It also reads Claude Code's transcripts under `~/.claude/projects` (read only) for titles,
current actions, sub-agents and scheduled wake-ups. To reach a bot's
chat it runs the `orca` CLI, from a quiet terminal titled "Pod" that it opens once in that bot's
workspace (Orca only accepts mail from a terminal).

## Settings

Settings → Plugins → Pod: language, default agent, agents in parallel (0 = no limit), whether to
show agents opened in Orca, how many done tasks stay on the board, whether a click opens the detail,
Telegram bot token and alerts.

## Telegram

1. In Telegram, open **@BotFather**, send `/newbot`, pick a name and a username ending in `bot`.
   BotFather answers with a token like `123456789:AAH…`.
2. Open your new bot (the `t.me/<username>` link BotFather gives you) and press **Start**.
3. In Orca: Settings → Plugins → Pod → **Telegram bot token**, paste the token. Pod checks it with
   Telegram, moves it into its encrypted store (the OS key store) and empties the field.
4. Run **Pod: connect Telegram** from Orca's command palette. Pod binds the chat that pressed
   Start and says hello there. Run it again any time for a test message.

**Telegram alerts** chooses what you get: when an agent needs you (default), also when one
finishes, or nothing. **Pod: disconnect Telegram** forgets the token and the chat; to move to
another chat, disconnect and connect again. Pod binds a chat only while none is bound, so someone
who finds your bot cannot take the alerts over. Messages go out from your computer: Orca must be
running and the Mac awake.

### Answering from Telegram

Each alert says which agent, folder and branch it comes from, the task, your last request and,
when the agent shows a choice, the question with its numbered options.

- **Buttons**: tap an option and Pod presses that number in the agent's terminal. The button
  turns into ✅ with what was sent.
- **Reply** to an alert (or just write, when only one agent is waiting) to send free text: into a
  question's "Type something" field, or as a new message when the agent asks nothing.
- Pod checks that the agent still shows the same question before it answers; if the screen moved
  on, it says so and sends the current one. Free text is refused on permission prompts (use the
  buttons), messages older than 10 minutes are ignored, and only the bound chat is heard.
- If the agent shows another question after your answer, a new alert follows.

## How it works

| Part | Files | |
| --- | --- | --- |
| Worker | `src/worker.ts`, `src/messages.ts`, `src/telegram.ts` | Keeps the queue in plugin storage, launches agents, follows `agent.status.changed`, reads replies with `orca agent list`, mails bots, updates the status bar |
| Panel | `src/panel.html`, `panel.css`, `panel.js`, `i18n.js` | The animated board (FLIP moves, pipes, counters), composer with dictation, detail tabs |
| Contract | `src/protocol.ts` | Types of the panel ↔ worker requests |

## Develop

```sh
orca plugin validate .
orca plugin test .                   # worker tests (src/worker.test.ts)
npx -p typescript tsc -p . --noEmit
orca plugin dev watch . --json       # load this folder into Orca and reload on save
```

## Known limits

- Dictation uses the frame's Web Speech API, which may be unavailable inside Orca; type instead.
- Telegram answers are tested with Claude Code's questions and permission prompts; multi-select
  questions and other agents' prompts may not be read.
- Pod cannot read or answer an agent that runs as a **chat** (not a terminal) unless it is a bot:
  click its card to open it in Orca.
- Usage-limit detection reads the agent's own messages ("usage limit reached", "resets 7pm").

## Credits

- Fonts: [Doto](https://github.com/oliverlalan/Doto), [Geist and Geist Mono](https://github.com/vercel/geist-font),
  SIL Open Font License 1.1 (`src/fonts/OFL.txt`).
- Claude and OpenAI logos from [simple-icons](https://simpleicons.org) (CC0). The marks belong to
  their owners and only identify which agent a card runs.

Code: MIT, see `LICENSE`.
