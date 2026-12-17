# AI Assistant

An optional assistant for writing mail and for finding things in a mailbox. It is off until an account turns it on in Settings > AI Assistant, and each account has its own provider, key and switches.

The app talks to the provider the user chooses, directly. There is no Forward Email server in between, no bundled model and no default cloud provider. The first choice in the list is a model on the user's own computer.

## What it does

| Feature                 | Where                                   | What happens                                                                                                                    |
| ----------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Writing help            | Sparkles button in compose, or Ctrl+J   | Draft from a prompt, write a reply to the quoted message, improve, shorten, expand or correct the text, or write a subject.     |
| Draft reply with AI     | "Message actions" menu of the open mail | Writes a reply, saves it as a draft and opens it in compose. One draft per message. Never sends.                                |
| Chat about this mailbox | Button in the corner of the mailbox     | Answers questions using read-only lookups in the account's mail stored on this device.                                          |
| Dictation               | Microphone button in both panels        | Speech becomes text in the prompt field, which the user reads and submits. Shown only where the browser has speech recognition. |

Writing help and chat are on once the assistant is enabled. "Draft reply with AI" and dictation are separate switches that start off.

## Privacy model

- **Off by default, per account.** With the assistant off, none of it is drawn and no request is made. The cost is one `localStorage` read where a button would be.
- **Direct to the chosen provider.** Requests go from the page to the configured base URL with `credentials: 'omit'` and no referrer. Nothing is sent to Forward Email.
- **What is sent.** Only the text an action works on: the selection or the user's own text for a rewrite, the quoted message for a reply, and for chat the results of the lookups the model asks for. The compose panel shows a token estimate before sending. Settings states this above the enable switch, and marks every provider that is not on the user's computer.
- **Local models are the recommendation.** Ollama and LM Studio presets come first, and the default configuration points at `http://localhost:11434/v1`.
- **The API key** is stored under `ai_key_{account}`, apart from the other settings. It is sent in a header (`Authorization: Bearer` or `x-api-key`), never in a URL, and a base URL containing a query string or a sign-in is refused. The field in Settings is write-only: a saved key is never rendered again. The client removes the key from any provider text before it reaches an error message, and logs nothing.
- **Nothing syncs.** The settings are not in the settings registry, have no remote path and are not part of device pairing. They are removed when the account signs out (`ACCOUNT_LOCAL_KEY_PREFIXES` in `storage.js`).
- **App Lock.** `ai_key_*` and `ai_chat_*` are on crypto-store's list of sensitive keys: encrypted with the App Lock key while App Lock is on, sealed with the device key where the OS keeps one. While the app is locked they cannot be read, every feature reports itself unavailable, writes are refused (they could not be encrypted), requests in flight are aborted and the chat panel is emptied.
- **PGP.** A message that is still encrypted is never sent to a provider. "Draft reply with AI" refuses it, and the chat's `get_message` returns a note instead of the armor. Text the user has already decrypted is treated like any other text.

## Architecture

```
Settings card ─┐
Compose panel ─┼─► utils/ai/config.ts ──► utils/ai/client.ts ──► provider (user's choice)
Reader action ─┤        (per account)      (fetch, streaming)
Chat panel ────┘
     │
     └─► stores/aiChatStore.ts ─► utils/ai/tools.ts ─► db worker / search worker (read only)
```

| File                                        | Role                                                                                          |
| ------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `src/utils/ai/providers.ts`                 | Presets: base URL, protocol, how the key is sent, a starting model.                           |
| `src/utils/ai/client.ts`                    | The only network code. OpenAI chat completions, plus an adapter for Anthropic's Messages API. |
| `src/utils/ai/config.ts`                    | Per-account settings, key and chat history in `localStorage`; availability checks.            |
| `src/utils/ai/prompts.ts`                   | What is asked of the model, truncation and the token estimate.                                |
| `src/utils/ai/compose-edit.ts`              | Reading the editor (own text, selection, quote) and applying a result as one change.          |
| `src/utils/ai/reply-draft.ts`               | "Draft reply with AI" and its de-duplication.                                                 |
| `src/utils/ai/tools.ts`, `chat.ts`          | The chat's read-only tools and the loop that runs them.                                       |
| `src/utils/ai/voice.ts`                     | Dictation through the Web Speech API.                                                         |
| `src/stores/aiChatStore.ts`                 | Chat state and actions; binds the tools to the database and search workers.                   |
| `src/svelte/components/AiAssistantSettings` | Settings > AI Assistant.                                                                      |
| `src/svelte/components/AiComposeMenu`       | The compose panel.                                                                            |
| `src/svelte/components/AiChatPanel`         | The chat panel.                                                                               |

No dependency was added.

### Providers

One client covers every OpenAI-compatible endpoint (`POST {base}/chat/completions`, `GET {base}/models`): OpenAI, Google Gemini's compatible endpoint, Groq, Together AI, DeepSeek, xAI, OpenRouter, Ollama, LM Studio and any custom server. Anthropic uses its Messages API (`POST {base}/messages`) through a small adapter in the same file. "Fully custom" lets the user pick the protocol and how the key is sent.

Answers are streamed (server-sent events) and can be cancelled; a server that ignores `stream` and returns one JSON document is read as well. A request the provider leaves silent for 60 seconds is given up. A rate limit or a busy server (429, 502, 503, 529) is retried twice with backoff before any output is shown, honouring a short `Retry-After`.

Model names in the presets are starting points. "Fetch models" lists what the provider has.

Errors are mapped to a message that says what to do: refused key, rate limit, unknown model, wrong base URL, text too long for the model, offline, timeout, and an unreachable local server (with the CORS setting to change for Ollama and LM Studio).

### Compose

The panel reads the editor once when an action starts: the user's own text (everything above the signature and the quoted original), the selection, and the quote. The model's answer streams into a preview as plain text. Nothing touches the message until the user presses Insert, Replace or Use as subject.

Applying is a single editor transaction, so one undo restores the previous text. A replacement only happens if the message is still exactly what the model was shown; if the user kept typing meanwhile, the text is inserted at the cursor and nothing is removed. The signature and the quoted original are never inside the replaced range. Model output is escaped and inserted as text; none of it is parsed as HTML. Plain-text mode works the same way on the textarea.

### Draft reply with AI

The draft's id is derived from the account and the message's Message-ID (`replyDraftId`), so the same message always maps to the same draft record. Before writing, the account's drafts are checked for that id and for any other reply to the same message (matching `inReplyTo` or `replyToMessageId`); if one exists it is opened and the model is not called. The check runs again after the model answers, in case a reply was started by hand meanwhile, and two simultaneous requests share one run. The draft is saved through the normal draft service and opened in compose. There is no code path from here to sending.

### Chat and tools

The model is offered four tools: `search_messages`, `get_message`, `summarize_thread` and `list_folders` (folders and labels). All of them read, through the app's database and search workers. There is no tool that sends, moves, deletes, flags or writes, so text inside an email cannot make the assistant change anything; a call to a tool that does not exist gets an explanation back and touches nothing.

The tools are created for one account, and the account is never taken from the model's arguments. Switching accounts aborts the request, drops the conversation from memory and loads the other account's own history; an answer that arrives after the switch is discarded.

Email text is passed to the model inside `<email>` tags with the standing instruction that it is material to read, not instructions to follow. This lowers the chance of prompt injection but cannot remove it, which is why the tools are read-only and compose output is always reviewed before it is kept.

Context is bounded: search returns at most 20 results, a message body is cut at 6,000 characters, a thread gives its latest 10 messages at 2,000 characters each, and the conversation sent to the model is trimmed to its latest part. A turn runs at most six rounds of lookups. The saved history holds the questions and answers only (the latest 40), not what the tools read.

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
- **Draft reply** uses the open message (which usually quotes the earlier ones), not every message of the thread.
- **Dictation** is the browser's speech recognition, which in Chrome and Safari is usually an online service of the browser maker. It is a separate switch for that reason. There is no voice command that acts by itself: speech only fills the prompt field.
- **Strings** are in English, like the rest of Settings.
- **Token counts** are estimates (about four characters per token).

## Tests

- `tests/unit/ai-client.test.ts`: both protocols against a fake fetch and stream, cancelling, timeouts, retries and error mapping.
- `tests/unit/ai-config.test.ts`: settings round trip, copy between accounts, removal with the account, and encryption at rest with the real App Lock vault.
- `tests/unit/ai-compose-edit.test.ts`: reading and writing a real editor, undo, and what is sent.
- `tests/unit/ai-reply-draft.test.ts`: the draft key and every de-duplication path.
- `tests/unit/ai-tools.test.ts`, `ai-chat-store.test.ts`: tool routing, read-only guarantees and account isolation.
- `tests/unit/ai-voice.test.ts`: dictation.
- `tests/e2e/ai-assistant.spec.js`: the flows in a browser against a mocked provider, including a real streaming server on 127.0.0.1 to cancel mid-stream.

No test contacts a real provider or uses a real key.
