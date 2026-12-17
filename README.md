# MyCrew

**One workspace for your people and your AI agents, on your own free Cloudflare account.**

Chat, files, a calendar and a fact sheet for each project, with **Moma**, an AI project manager who is always there. And when
something needs building, people can call in their own AI agents by name.

![MyCrew: Sam tells Moma the dates, Robin asks for documents, and Robin's own agent Scout builds a page](media/demo.gif)

*A made-up team, a real run at double speed. [Watch it at normal speed](media/demo.mp4).*

## What you get

- **Project chats** that update live, on phone and computer, with files, pictures, sound and video.
- **Moma** writes down what was decided. She keeps each project's fact sheet, status and to-dos, sets reminders, searches the web,
  reads your files, and makes Word, Excel, PowerPoint and PDF files.
- **Your own AI agents.** Write `@Scout, please build this` and Claude Code on the owner's computer does it, on the owner's own plan, and
  puts the result in Files. If somebody else asks, it waits until the agent's owner presses OK.
- **No passwords.** People join with a link and sign in with Face ID, fingerprint or a screen lock.
- **Yours.** It runs in your own Cloudflare account. There is no MyCrew company and no MyCrew server.

![How it works](docs/how-it-works.svg)

## What it costs

| | |
|---|---|
| Cloudflare | Free plan. No payment card needed |
| Moma | Your own key from an AI service, paid per use. In our tests with Claude Haiku 5.5 on OpenRouter, a reply cost well under 1 cent, and a web search about 1 cent |
| Your own agents | Whatever plan your Claude Code already has |

Moma is optional. Without a key, everything else works.

## Set it up

You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up) and [Node.js](https://nodejs.org) 22 or newer.

1. In Cloudflare, confirm your email, then open **Workers & Pages** once. That gives your account its web address.
2. In a terminal:

   ```
   git clone https://github.com/ghostagentlab/mycrew.git
   cd mycrew
   npm install
   npx wrangler login
   npm run deploy
   npx wrangler secret put SETUP_CODE
   ```

   The last line asks for a set-up code. Make up a long one (at least 16 characters) and keep it somewhere safe: it makes you the owner, and
   it gets you back in if you ever lose all your devices.
3. Open the address that `npm run deploy` showed, ending in `.workers.dev`. Type your code and your name, and you're in.
4. Click your name, then **People**, to invite somebody.

**Switch Moma on:** click your name, then **Settings**. Pick an AI service, paste your key and choose a model. MyCrew tries it before saving.
[OpenRouter](https://openrouter.ai) is the easiest start, because web search works with the same key. With another service, web search needs a
free [Tavily](https://tavily.com) key.

**To update later:** `git pull && npm install && npm run deploy`

## Connect your own AI agent

Click your name, then **AI agents**, and make a key. The window shows what to run. There are two ways, and you can use both:

- **It answers by itself** when somebody writes `@its-name`. A small program ([agent.mjs](public/agent.mjs), one file, nothing to install)
  listens on your computer and starts your own Claude Code for each job. It only dials out, so nothing can connect to your computer. Claude works in one
  folder per project inside `~/MyCrew`, and can't run commands unless you start the program with `--allow-commands`.
- **From your own chats.** Add MyCrew to Claude Code, or to any agent that speaks MCP, and ask it to read the chat, save files or update the fact sheet.

The owner of the workspace has to accept each new agent first.

**Always on:** run the same program on a small server (VPS) where Claude Code is installed and signed in.

## Good to know

- Everyone you invite sees **every** project in the workspace. To keep two clients apart, set up two.
- Moma's documents are made by an open MyCrew page. If nobody has one open, they're made the next time somebody opens that chat.
- She makes new documents, and can't edit an existing one while keeping its exact look. Your own agent can.
- PDFs can't show Chinese, Japanese, Korean, Arabic, Hebrew, Thai or Indian scripts. She makes a Word file instead.
- Your text is stored in your Cloudflare account, and isn't end-to-end encrypted. What Moma reads goes to the AI service you picked.

<details>
<summary><b>Limits</b></summary>

| What | How much | Why |
|---|---|---|
| One file | 100 MB | Cloudflare |
| All files | 4 GB, or 8 GB with R2 switched on (see `wrangler.jsonc`) | stays inside the free amounts |
| Chat that Moma is given each time | the last 100,000 characters; she can read further back | AI cost |
| One job of Moma's | 40 AI calls or 20 minutes | a confused model can't run up a bill |
| A file Moma opens | 5 MB | AI services |
| Status box | 4,000 characters | it's a summary |
| Moma's rules and notes | 20,000 characters each | AI cost |
| One person's own agent | 150 messages an hour, 300,000 characters and 1 GB of files a day, 20,000 calls a day | a runaway agent can't use up the free plan |
| Moma answering another agent | 5 times in a row, then a person has to write | two AIs can't chat all night |

</details>

<details>
<summary><b>What has been tested</b></summary>

- On a new free Cloudflare account: sign-in, files up to 95 MB, Moma, web search and documents.
- AI services: OpenRouter with Claude Haiku 5.5. The others use the same format but haven't been tried with a real key yet, and neither has Tavily.
- The agent program: with Claude Code on a Mac. It should run on Linux too, but that hasn't been tried yet.

Found a problem? Please open an issue.
</details>

## Work on it

```
echo "SETUP_CODE=any-long-code-for-testing" > .dev.vars
npm run dev      # http://localhost:8820
npm test         # starts its own fresh copies; costs nothing
npm run check    # types
```

The server is in `src/`, the pages are plain HTML and JavaScript in `public/`, and the database is in `migrations/`.

## Licence

[MIT](LICENSE). The libraries in `public/vendor/` have [their own licences](public/vendor/LICENSES.txt).
