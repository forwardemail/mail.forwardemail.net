# AI Assistant

An optional assistant for writing mail and for finding things in a mailbox. It is off until an account turns it on in Settings > AI Assistant, and each account has its own provider, key and switches.

The app talks to the provider the user chooses, directly. There is no Forward Email server in between, no bundled model and no default cloud provider. The first choice in the list is a model on the user's own computer.

## What it does

| Feature                  | Where                                                               | What happens                                                                                                                                                                           |
| ------------------------ | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Writing help             | Selection toolbar, reply chips, Sparkles button or Ctrl+J           | Draft, reply, improve, shorten, expand, correct, change the tone, translate, or suggest a subject. The result appears in the message as a tracked change to accept, adjust or discard. |
| Templates                | The blanks bar in a reply, and the template editor                  | Finds what goes in a template's blanks in the email being answered, or suggests which words of a message to make blanks. See [Templates](./templates.md).                              |
| Draft reply with AI      | "Message actions" menu, and the summary card                        | Writes a reply, saves it as a draft and opens it in compose. One draft per message. Never sends.                                                                                       |
| Draft for review with AI | Right-click menu, "Message actions" menu, bar for selected messages | Writes replies in the background, saves them in Drafts and labels the messages they answer. Never sends.                                                                               |
| Summarize                | Sparkles button by the open message's actions                       | A few points about the conversation, each linked to its message, and what it asks of the reader, with Add to calendar for a deadline.                                                  |
| Catch me up              | Button next to the Inbox title                                      | The unread inbox mail on this device, sorted into needs a reply, worth knowing, and newsletters, with Mark read and Archive per group.                                                 |
| Search in plain words    | "Ask AI" in the search box when it holds a sentence                 | The words typed become search terms in the box, editable, with "Search words as typed" to undo.                                                                                        |
| Chat about this mailbox  | Button in the corner of the mailbox                                 | Answers from lookups in the account's mail on this device, with numbered links to the messages, and can suggest archive, move or mark read for the user to confirm.                    |
| Dictation                | Microphone button in the panels                                     | Speech becomes text in the prompt field, which the user reads and submits. Shown only where the browser has speech recognition.                                                        |

Writing help, chat, summaries (with Catch me up) and plain-language search are on once the assistant is enabled; each has its own switch. "Draft reply with AI" and dictation are separate switches that start off. Nothing is sent to the provider until the user presses a button or a shortcut: opening a message, a reply or the search box sends nothing.

## Privacy model

- **Off by default, per account.** With the assistant off, none of it is drawn and no request is made. The cost is one `localStorage` read where a button would be.
- **Direct to the chosen provider.** Requests go from the page to the configured base URL with `credentials: 'omit'` and no referrer. Nothing is sent to Forward Email.
- **What is sent.** Only the text an action works on: the selection or the user's own text for a rewrite, the quoted message for a reply, the stored messages of the conversation for a summary, sender, subject and preview line (no body) of at most 40 unread messages for Catch me up, only the typed words and today's date for plain-language search, and for chat the results of the lookups the model asks for. The compose panel shows a token estimate before sending, and the review bar, summary card and Catch me up name where the request went. Settings states this above the enable switch, and marks every provider that is not on the user's computer.
- **Local models are the recommendation.** Ollama and LM Studio presets come first, and the default configuration points at `http://localhost:11434/v1`.
- **The API key** is stored under `ai_key_{account}`, apart from the other settings. It is sent in a header (`Authorization: Bearer` or `x-api-key`), never in a URL, and a base URL containing a query string or a sign-in is refused. The field in Settings is write-only: a saved key is never rendered again. The client removes the key from any provider text before it reaches an error message, and logs nothing.
- **Nothing syncs.** The settings are not in the settings registry, have no remote path and are not part of device pairing. They are removed when the account signs out (`ACCOUNT_LOCAL_KEY_PREFIXES` in `storage.js`).
- **App Lock.** `ai_key_*` and `ai_chat_*` are on crypto-store's list of sensitive keys: encrypted with the App Lock key while App Lock is on, sealed with the device key where the OS keeps one. While the app is locked they cannot be read, every feature reports itself unavailable, writes are refused (they could not be encrypted), requests in flight are aborted and the chat panel is emptied.
- **PGP.** A message that is still encrypted is never sent to a provider. "Draft reply with AI" refuses it, and the chat's `get_message` and the summary return a note instead of the armor. Text the user has already decrypted is treated like any other text. "Draft for review with AI" also decrypts the messages the user selects, with the keys at hand.

## Architecture

```
Settings card ─┐
Compose panel ─┼─► utils/ai/config.ts ──► utils/ai/client.ts ──► provider (user's choice)
Reader action ─┤        (per account)      (fetch, streaming)
Chat panel ────┤
Summary, search,┘
Catch me up
     │
     └─► stores/aiChatStore.ts ─► utils/ai/tools.ts ─► db worker / search worker (read only)
              │
              └─► utils/ai/chat-actions.ts ─► mailbox store (only after Confirm)
```

| File                                        | Role                                                                                          |
| ------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `src/utils/ai/providers.ts`                 | Presets: base URL, protocol, how the key is sent, a starting model.                           |
| `src/utils/ai/client.ts`                    | The only network code. OpenAI chat completions, plus an adapter for Anthropic's Messages API. |
| `src/utils/ai/config.ts`                    | Per-account settings, key and chat history in `localStorage`; availability checks.            |
| `src/utils/ai/prompts.ts`                   | What is asked of the model, truncation and the token estimate.                                |
| `src/utils/ai/compose-edit.ts`              | Reading the editor (own text, selection, quote) and where a proposal goes.                    |
| `src/utils/ai/ai-review.ts`                 | The TipTap extension that shows a proposal in the message and applies it as one change.       |
| `src/utils/ai/compose-session.ts`           | One compose window's AI: run, stream, retry, adjust, accept, discard, subject suggestion.     |
| `src/utils/ai/format.ts`                    | The light Markdown the models write, to escaped HTML or plain text.                           |
| `src/utils/ai/summary.ts`                   | Summarize, kept in memory per conversation for the session.                                   |
| `src/utils/ai/search-query.ts`              | A question into the app's search operators, keeping only valid ones.                          |
| `src/utils/ai/catch-up.ts`                  | Sorting unread mail into groups.                                                              |
| `src/utils/ai/chat-actions.ts`              | Runs a change the chat suggested, after the user confirms it.                                 |
| `src/utils/ai/reply-draft.ts`               | "Draft reply with AI" and its de-duplication.                                                 |
| `src/utils/ai/review-drafts.ts`             | "Draft for review with AI": several messages, one after the other.                            |
| `src/utils/ai/review-label.ts`              | The label on a message whose draft waits to be read, and taking it off.                       |
| `src/utils/ai/tools.ts`, `chat.ts`          | The chat's read-only tools and the loop that runs them.                                       |
| `src/utils/ai/voice.ts`                     | Dictation through the Web Speech API.                                                         |
| `src/stores/aiChatStore.ts`                 | Chat state and actions; binds the tools to the database and search workers.                   |
| `src/svelte/components/AiAssistantSettings` | Settings > AI Assistant.                                                                      |
| `src/svelte/components/AiComposeMenu`       | The compose panel.                                                                            |
| `AiSelectionMenu`, `AiReviewBar`            | The toolbar over selected text, and the bar under a proposal.                                 |
| `AiReplyChips`, `AiSubjectSuggest`          | One-click reply starters, and the subject suggestion.                                         |
| `AiSummaryCard`, `AiCatchUp`                | The summary in the reader, and Catch me up over the inbox.                                    |
| `src/stores/calendarDraft.ts`               | An event filled in from a summary, handed to Calendar in memory (never in the URL).           |
| `src/svelte/components/AiChatPanel`         | The chat panel.                                                                               |

`@tiptap/pm` (already installed through TipTap) is a direct dependency so the review extension can import ProseMirror.

### Providers

One client covers every OpenAI-compatible endpoint (`POST {base}/chat/completions`, `GET {base}/models`): OpenAI, Google Gemini's compatible endpoint, Groq, Together AI, DeepSeek, xAI, OpenRouter, Ollama, LM Studio and any custom server. Anthropic uses its Messages API (`POST {base}/messages`) through a small adapter in the same file. "Fully custom" lets the user pick the protocol and how the key is sent.

Answers are streamed (server-sent events) and can be cancelled; a server that ignores `stream` and returns one JSON document is read as well. A request the provider leaves silent for 60 seconds is given up. A rate limit or a busy server (429, 502, 503, 529) is retried twice with backoff before any output is shown, honouring a short `Retry-After`.

Model names in the presets are starting points. "Fetch models" lists what the provider has.

Errors are mapped to a message that says what to do: refused key, rate limit, unknown model, wrong base URL, text too long for the model, offline, timeout, and an unreachable local server (with the CORS setting to change for Ollama and LM Studio).

### Small context windows (local models)

A model on the user's computer usually runs with a far smaller context window than it was trained for: Ollama starts a model at 4,096 tokens unless the machine has a large GPU, `OLLAMA_CONTEXT_LENGTH` is set or the Modelfile sets `num_ctx`. Its OpenAI-compatible endpoint cannot be asked for more, and a request that is longer is not refused. Ollama cuts it without saying so: its log has `truncating input prompt limit=2051 prompt=13923`, and the client is told nothing. Half the window is kept, from the end of the request, so the instructions, the tool definitions and the question are what is lost. Measured with `ministral-3:3b`: asked "What needs a reply from me?" in English after a lookup that returned a long thread, the model saw only the tail of that thread and answered in Russian about one order in it, with words half in one alphabet and half in another.

So every request is cut by the app first (`src/utils/ai/limits.ts`, applied in `chat()` for every function of the assistant):

- **The window.** An Ollama server (the Ollama preset, or any address on port 11434) is asked at the same address the requests go to: `POST /api/show` for whether the model calls tools and for a `num_ctx` of its own, and `GET /api/ps` for the window the loaded model really runs with. Until the model is loaded the window is taken to be 4,096 tokens. Any other server on this computer (LM Studio, llama.cpp) is taken to have 4,096 as well. A hosted provider is left to its own limit and its own error. What was learned is kept for five minutes, in memory.
- **The budget.** A quarter of the window, at most 1,024 tokens (or the user's "Longest answer"), is left for the answer. The rest is counted at three characters to a token, which holds for mail handed over as JSON.
- **What is cut.** Earlier turns of the conversation go first. Then what the mailbox lookups returned is cut to one even length, each result still after the call it answers. Then the text a request is about (a long message being answered, a draft being rewritten), with its `<email>` or `<draft>` tag still closed and a note that it was cut. The instructions and the latest question go last. Summarize cuts every message of the thread to the same length instead, so the latest messages are not the ones lost.
- **Tools.** A model that Ollama says cannot call tools is not offered any. Asked about the mailbox it says that it cannot look, without a request being made; asked about the draft or the selection, which go with the question, it answers without tools.
- **Sampling.** Nothing is sent that the user did not set: with "Provider's default" there is no `temperature`, `top_p` or `max_tokens` in the request, so the model's own settings apply (0.15 for `ministral-3`).
- **An answer that is not language** (words in two alphabets at once, brackets closing inside words, control characters) is not shown as an answer. The request fails with a message that says what to do: try again, ask about less, raise the context window of the server, or choose another model.

### Compose

The editor is read once when an action starts: the user's own text (everything above the signature and the quoted original), the selection, and the quote. The answer streams into the message itself as a proposal: the text it would replace is struck through and the new text is shown after it, in a widget decoration that is not part of the document. The bar under it offers Accept (Replace or Insert), Discard, Try again, and a field to ask for a change ("shorter", "warmer"), which sends the previous answer back with the instruction. Esc discards; Esc while it is writing stops it and keeps what came.

Accepting is a single editor transaction, so one undo restores the previous text; showing and discarding a proposal add nothing to the undo history. The proposal's range is mapped through every edit made meanwhile. If the text inside it is still exactly what the model was shown, it is replaced; if the user changed it, the answer is inserted after that paragraph and nothing is removed. The signature and the quoted original are never inside the range. Models may answer in light Markdown (lists and bold); it is escaped first and then turned into paragraphs, lists and emphasis, so nothing in an answer is parsed as HTML. Plain-text mode shows the proposal in the panel and applies it to the textarea with the Markdown removed.

Selecting text in the user's own part of the message shows a toolbar (Improve, Shorten, Fix, Tone, Translate, Ask AI). An empty reply shows reply starters (Agree, Decline, Ask for details, Thank them) that send nothing until one is pressed. The subject field has a suggestion button once the message has text.

### Summarize and Catch me up

Summarize reads the conversation the way the chat's `summarize_thread` does (stored messages only, latest 10, encrypted ones left out) and asks for JSON: up to four points with the numbers of the messages they come from, and up to three things the reader is asked to do, with a deadline when there is one. Numbers the model was never given link nowhere; a date that does not parse is dropped; an answer in prose still shows as points. The summary is kept in memory for the session, keyed by account, message and the newest message's date, so reopening it does not ask again. Add to calendar puts the event in an in-memory store and opens Calendar, which opens the new-event dialog with it filled in for the user to save; a draft no calendar took within a minute is dropped.

Catch me up sends the sender, subject and preview line of up to 40 unread inbox messages, newest first. Every message lands in a group: those the model left out, or put in a group that does not exist, go to "Worth knowing". Mark read and Archive act on a group through the same code as the chat's confirmed actions.

### Search in plain words

When the search box holds three or more words and no operator, an "Ask AI" button appears (or Ctrl+Enter). Only the typed words and today's date are sent. The answer is kept only as far as it is the app's own search syntax: known operators (`from:`, `to:`, `subject:`, `in:`, `label:`, `is:unread|read|starred`, `has:attachment`, `before:`/`after:` with real dates, `larger:`/`smaller:`), plain words, at most ten tokens; a sentence back counts as no answer. The result replaces the text in the box, where it can be edited, and a note under the box offers "Search words as typed".

### Draft reply with AI

The draft's id is derived from the account and the message's Message-ID (`replyDraftId`), so the same message always maps to the same draft record. Before writing, the account's drafts are checked for that id and for any other reply to the same message (matching `inReplyTo` or `replyToMessageId`); if one exists it is opened and the model is not called. The check runs again after the model answers, in case a reply was started by hand meanwhile, and two simultaneous requests share one run. The draft is saved through the normal draft service and opened in compose. There is no code path from here to sending.

### Draft for review with AI

The same draft, without opening compose, for one message or up to 20 selected conversations (`draftForReview` in `mailboxActions.ts`). It shares the "Draft a reply" switch, which starts off.

- For a conversation, the latest message received is answered. Messages are drafted one at a time, so a model on the user's own computer gets one request at a time.
- A message never opened on this device is fetched first. If it cannot be loaded, nothing is drafted: a reply to the preview line alone would answer half a question. An encrypted message is read when a key saved or unlocked on this device opens it, without asking for a passphrase; one that no key here opens is left out. Its text then goes to the provider, and its quote into the draft, as when a reply is written by hand.
- Once the draft is saved, the message gets the account's review label, `human-review` unless it was renamed in Settings > AI Assistant. A message that already has the label is skipped. The label travels with the message, so this also holds for a draft written on another device.
- What is left out is sorted out first, from what the device knows, so the progress counts only replies being written. The result names each reason ("Already drafted", "Encrypted") and leads to the Drafts folder.
- A failure does not stop the others, except one every message would meet, such as a wrong key. The failed ones can be tried again from the message at the end.
- The reader shows "A reply draft is waiting for your review" on a message with the label, with a button that opens the draft from this device, or else from the server's Drafts folder.
- The label comes off when the reply is sent (`markOriginalAnswered`, which every way of sending calls) and when the draft is discarded in compose. A reply sent from another mail app, or a draft deleted from the Drafts list, leaves it on.
- Send and Schedule ask first while the text still has a `[check: ...]` note, in the dialog used for empty template blanks.

### Your own knowledge

The app itself knows nothing about the user's business beyond the standing instructions. For replies that need more, point "Custom (OpenAI-compatible)" at a server that looks things up before it answers, such as the assistant gateway: each of its assistants is a model name that "Fetch models" lists. Such a server recognizes a request to write an email by its first line, "Write the body of a reply" or "Write the body of an email" (`composeMessages` in `prompts.ts`). `tests/unit/ai-reply-draft.test.ts` holds that line in place.

### Chat and tools

The model is offered four tools that read, `search_messages`, `get_message`, `summarize_thread` and `list_folders` (folders and labels), and one that only shows something: `propose_action` (archive, move to an existing folder, or mark as read). A proposal checks that the messages belong to the account and the folder exists, then appears in the chat as a card listing a few of the messages; nothing changes until the user presses Confirm, and it runs at most once. Confirm refuses when the account on screen is no longer the chat's account. The cards are not saved, so a reload never brings back a change to confirm. There is no tool that sends, deletes, flags or writes, so text inside an email cannot make the assistant do more than suggest; a call to a tool that does not exist gets an explanation back and touches nothing.

Every message the tools show gets a number, the same one for the whole conversation, and the model is asked to cite it as `[n]`. The answer shows those as links that open the message, with a list of sources under it; the sources are saved with the answer. When a message is open, the chat knows its id, subject and sender (not its text) so "this email" can be asked about; the chip that says so can be removed.

The tools are created for one account, and the account is never taken from the model's arguments. Switching accounts aborts the request, drops the conversation from memory and loads the other account's own history; an answer that arrives after the switch is discarded.

Email text is passed to the model inside `<email>` tags with the standing instruction that it is material to read, not instructions to follow. This lowers the chance of prompt injection but cannot remove it, which is why the tools only read, changes wait for a confirmation, and compose output is always reviewed before it is kept.

Context is bounded: search returns at most 20 results, a message body is cut at 6,000 characters, a thread gives its latest 10 messages at 2,000 characters each, and the conversation sent to the model is trimmed to its latest part. For a model with a small context window all of it is cut further to fit (see "Small context windows"). A turn runs at most six rounds of lookups. The saved history holds the questions, answers and their sources (the latest 40), not what the tools read.

## Content Security Policy change

The policy's `connect-src` previously listed only Forward Email's API and GitHub's. A request from the page to any other host was blocked, so no user-chosen AI endpoint could work. `connect-src` now also allows:

```
https: http://localhost:* http://127.0.0.1:*
```

in `index.html`, `compose.html` and `src-tauri/tauri.conf.json`.

Why this shape:

- The endpoint is the user's choice (a preset, a company gateway, a self-hosted server), so a fixed list of hosts cannot cover it, and a `<meta>` policy cannot be changed at run time.
- `https:` is as narrow as that allows. Plain `http:` is allowed only for the two loopback names, for a model on the same computer. `ws:` and `wss:` are unchanged.
- What this gives up is small. `img-src` already allowed `https:`, so `connect-src` was not what stood between a script in the page and the network. `script-src`, `frame-src`, `object-src`, `base-uri` and `form-action` are unchanged, so what can run in the page is exactly what could before.
- The email reader frame is not affected. Its own policy is `default-src 'none'` with no `connect-src`, a frame's policy is combined with the page's, and the stricter rule wins. The isolation probe and its tests are untouched.
- The client checks the base URL before every request and refuses anything the policy would block (plain `http:` to another host, a non-web scheme), so a mistyped address produces a message in the panel, not a policy violation.
- The Diagnostics check that proves the policy is enforced now probes a plain `http:` address, which is still blocked.

The alternative considered was a separate same-origin frame with its own, wider policy, used as a fetch relay, leaving the page's policy as it was. It was not chosen: a script in the page could use the relay just as well, Tauri applies one policy to every document so it would not help there, and it adds a message-passing layer to audit.

## Limitations

- **CORS decides what works in a browser.** A provider must accept requests from a web page. Some do (Anthropic needs the browser-access header, which the client sends); one that does not fails with a network error, and the message says so. Which providers accept browser requests has not been checked against the live services. Ollama needs the app's origin in `OLLAMA_ORIGINS`; LM Studio needs "Enable CORS".
- **Local models from a hosted page.** Chrome and Firefox let an `https://` page call `http://localhost`. Other browsers may block it as mixed content. A model on another machine of the local network must be served over HTTPS.
- **Desktop and mobile apps.** The same code runs in the Tauri apps and the policy change is in `tauri.conf.json`. Reaching `http://localhost` from the iOS and Android webviews depends on the platform's cleartext rules and has not been verified on devices. A compose window opened as its own window reads the assistant's settings from storage; where a window has separate storage, or App Lock is on, the assistant is not shown there.
- **Terminal app.** The terminal client draws the same components, so the settings and panels are there, but they have not been tried in a terminal. Dictation is not available there.
- **Chat reads what is on the device.** It searches the local index and cache, not the server, so mail that has not been synced is not found. Demo mode has no local cache.
- **Tools need a model that supports them.** With a model that refuses tool calls, the chat says so and does not read the mailbox.
- **Draft reply and compose replies** use the open message (which usually quotes the earlier ones), not every message of the thread.
- **Summaries and Catch me up read what is on the device**, like the chat: a message whose body was never opened is summarized from its preview.
- **Reply starters are fixed intents** (agree, decline, ask, thank), not suggestions generated from the message, so nothing is sent before one is pressed.
- **The chat is a floating panel**, not docked beside the reader.
- **Dictation** is the browser's speech recognition, which in Chrome and Safari is usually an online service of the browser maker. It is a separate switch for that reason. There is no voice command that acts by itself: speech only fills the prompt field.
- **Strings** are in English, like the rest of Settings.
- **Token counts** are estimates (about four characters per token).

## Tests

- `tests/unit/ai-client.test.ts`: both protocols against a fake fetch and stream, cancelling, timeouts, retries and error mapping.
- `tests/unit/ai-config.test.ts`: settings round trip, copy between accounts, removal with the account, and encryption at rest with the real App Lock vault.
- `tests/unit/ai-compose-edit.test.ts`: reading a real editor, proposals in the message, accepting after edits elsewhere and inside the range, undo, and what is sent.
- `tests/unit/ai-compose-session.test.ts`, `ai-format.test.ts`: the compose flow (stream, stop, retry, adjust, accept) and the Markdown conversion, including escaping.
- `tests/unit/ai-reader.test.ts`: summaries and their links, plain-language search and what it keeps, Catch me up grouping and what it sends, and the Calendar hand-off.
- `tests/unit/ai-reply-draft.test.ts`: the draft key and every de-duplication path.
- `tests/unit/ai-review-drafts.test.ts`: drafting for several messages, failures, cancelling, and the review label.
- `tests/unit/ai-tools.test.ts`, `ai-chat-store.test.ts`: tool routing, numbering and sources, proposals that change nothing until confirmed, and account isolation.
- `tests/unit/ai-voice.test.ts`: dictation.
- `tests/unit/ai-limits.test.ts`: the budget, what is cut and in which order, what an Ollama server is asked and what is assumed when it does not answer, a model without tools, and what counts as an answer that is not language.
- `tests/e2e/ai-assistant.spec.js`: the flows in a browser against a mocked provider, including a real streaming server on 127.0.0.1 to cancel mid-stream.
- `tests/e2e/ai-real-model.spec.js`: every function of the assistant against a real model served by Ollama, with nothing mocked on the model's side. Each answer must be language (ordinary words in the alphabet asked for, no word in two alphabets, no control characters, none of the model's own notation, no word-per-line stream) and, where any model manages it, about what it was given. One test sends a message longer than the model's window and checks that the app cut it to fit.

### The real-model run

The `ai-real-model` job of `.github/workflows/ci.yml` installs a pinned Ollama release on the runner (checked by its sha256), downloads `qwen2.5:1.5b` (cached between runs), loads it with one question and runs the spec with one worker. The model answers on 127.0.0.1; nothing leaves the runner. The same run on your own machine:

```bash
ollama serve &                 # OLLAMA_ORIGINS=http://localhost:4173
ollama pull qwen2.5:1.5b
AI_REAL_BASE_URL=http://127.0.0.1:11434/v1 AI_REAL_MODEL=qwen2.5:1.5b \
  pnpm exec playwright test tests/e2e/ai-real-model.spec.js --project=web-chromium --workers=1
```

Without those two variables the spec is skipped, so the default `pnpm test:e2e` never needs a model. No test contacts a hosted provider or uses a real key.
