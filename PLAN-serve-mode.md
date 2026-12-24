# Plan: OpenAI-compatible Serve Mode for lmx-engine

> **Status (updated 2026-12-24, against v0.2.0 / bf8dc4c): not started.**
> Plan re-verified against current code; corrections folded in below.

Goal: point opencode (or any OpenAI-compatible client) at LocalMaxxer's engine:
`http://127.0.0.1:8787/v1` with `/v1/models` and `/v1/chat/completions` (SSE streaming).

## Current architecture (re-verified)

- `engine/src/main.rs` — `serve()` (~line 608) reads length-prefixed JSON frames from
  **stdin**, dispatches via `handle()` (~line 194) for `hello`/`load`/`gen`/`cancel`/`shutdown`,
  spawns `runtime::generate()` per request. `State` already keeps a `gens` map of
  `Arc<AtomicBool>` cancel flags per gen id — reuse that pattern.
- `engine/src/runtime.rs` — `generate()` and `generate_agent()` push events via `ipc::send()`
  → **stdout only**. Confirmed event inventory:
  - `gen_start` (prompt_tokens, prefilled_tokens)
  - `tokens` — token deltas (`text`, `count`, `think` flag for reasoning)
  - `tool_prep` — streamed tool-call argument text (`name`, `delta`, state start/progress/end)
  - `tool_call`, `tool_ask`, `tool_start`, `tool_exec`, `tool_question`, `tool_result`
  - `turn_end` (agent loop), `done` (stats: tokens, prompt_tokens, prefilled_tokens, ttft_ms, secs),
    `error`, `skill`
- `engine/src/ipc.rs` — small: `send()`, `read_frame()`, `log()`. All output funnels through
  `send()` — one choke point for the subscriber layer.
- `engine/src/main.rs::generate_cli()` — precedent for using the runtime **without** the stdin
  IPC loop. `load()` + `ensure_hw()` + `spawn_idle_watch()` are reusable in api mode.
- `runtime::find_model_file(model_id)` — exists; use it to mark downloaded models in `/v1/models`
  (same as the `hello` handler does).
- Dependencies: only `ash`. Keep it that way (std::net, hand-rolled HTTP/1.1).

## Phase 1 — Core chat completion (streaming + non-streaming)

1. **Event routing layer** (`engine/src/ipc.rs`)
   - Add a global subscriber registry: `subscribe(id) -> mpsc::Receiver<Json>` / `unsubscribe(id)`.
   - In `ipc::send()`: if a subscriber exists for the message's `id`, deliver there **in addition
     to** stdout — stdout stays untouched when no subscriber, so the Electron app is unaffected.
   - Registry keyed by gen id; entries removed on `done`/`error` (and on unsubscribe).

2. **Minimal HTTP server** (new `engine/src/api.rs`)
   - `std::net::TcpListener` + thread-per-connection; parse request line, headers, body.
   - Routes:
     - `GET /v1/models` → list from `catalog::MODELS`, mark downloaded via
       `runtime::find_model_file`, include `max_context` per model.
     - `POST /v1/chat/completions` → 200 SSE (`text/event-stream`) when `stream: true`,
       else buffered JSON until `done`.
     - `GET /health` → ok.
   - OpenAI JSON shapes: `chat.completion` / `chat.completion.chunk` objects,
     `id: "chatcmpl-<gid>"`, `model`, `choices[0].delta/final_message`, `finish_reason`.
   - Event mapping: `tokens` → delta chunks (map `think` deltas to `reasoning_content` if we
     want to expose it, else skip); `done` → final chunk + `finish_reason: "stop"` (or
     `"length"` when Turn.full); `error` → HTTP 4xx/5xx pre-stream, SSE error event mid-stream.

3. **Request handling**
   - Map OpenAI messages → `runtime::ChatMessage` with a small adapter in api.rs — do **not**
     reuse `runtime::parse_messages` directly: it expects the internal shape (`tool_calls` as
     `{name, args: object}`; content as plain string), while OpenAI sends
     `{id, function: {name, arguments: <JSON string>}}` and content sometimes as an array of
     parts. Roles: support `user`/`assistant`/`system`/`tool`.
   - Params: `GenParams` already exposes `temp`, `top_p`, `top_k`, `max_tokens`, `think_limit`,
     `no_tools`, `effort` — just map `temperature`/`top_p`/`max_tokens`. `stop` sequences are
     **not supported** (stop tokens are hardcoded specials in `run_turn`) — ignore silently in
     Phase 1.
   - Reuse `load()` for lazy model load; API mode runs its own `State`, skipping the stdin loop.
   - Cancellation: store `Arc<AtomicBool>` per gid (same as `State.gens`); set on client
     disconnect.

4. **CLI entry** (`engine/src/main.rs::main`, ~line 1145)
   - `lmx-engine api [--port 8787] [--model <id>] [--context N]`
   - `pool::init()`, `ensure_hw()`, idle-unload watch reuse; no parent-pid watch, no stdin loop.

## Phase 2 — Tool calls (needed for opencode to be a real coding agent)

opencode executes tools itself and expects the model to return `tool_calls`;
LocalMaxxer's runtime executes tools *internally*. Two sub-options:

- **2a (recommended):** Pass the request's `tools` through; when the model emits a tool call,
  surface it as an OpenAI `tool_calls` delta with `finish_reason: "tool_calls"` and end the
  response (no local execution). **Easier than it looked**: `run_turn` already returns
  `Turn { text, reasoning, calls, ... }` and `Out::push` already streams tool-argument text
  incrementally as `tool_prep` progress events (`name` + `delta`) — feed those straight into
  OpenAI `tool_calls` argument deltas. The remaining work is a "stop at first tool call, don't
  execute" flag in the `run_turn`/`generate` path (tool execution only happens in
  `generate_agent` via `run_tool`, so plain `generate()` may already be close — verify).
- **2b (fallback):** Run the internal agent loop (`generate_agent` with `cfg.bypass = true`),
  expose only the final text. Simpler, but tools run locally with no user visibility.

## Phase 3 — Polish

- `/v1/completions` (raw prompt in) if desired.
- Token usage stats in responses — `done` events already carry full stats
  (tokens, prompt_tokens, ttft_ms, secs); map to OpenAI `usage`.
- Config via env (`LMX_API_PORT`, `LMX_API_MODEL`) and app integration
  (Settings toggle "Allow local API", so the app can spawn the engine in api mode).
- README section + opencode config snippet.

## Testing

- `curl http://127.0.0.1:8787/v1/models`
- `curl -N .../v1/chat/completions -d '{"model":"qwen4-35b-a3b","stream":true,"messages":[{"role":"user","content":"hi"}]}'`
- Verify Electron app still works unchanged (stdout path untouched).
- Wire opencode with `@ai-sdk/openai-compatible`, baseURL `http://127.0.0.1:8787/v1`.

## Risks

- Event routing must not slow the token stream (subscriber check is one map lookup per
  message — fine, but keep the lock free of blocking work).
- Concurrency: `run_turn` serializes on the gpu mutex and `State` assumes one loaded model;
  API should reject concurrent requests — start with: single slot, 503 when busy.
- Context overflow: `run_turn` already returns a clear error ("This chat is X tokens long…")
  when the prompt exceeds context — just map `error` events to 400 for those; opencode's large
  system prompts make this likely.
- `tokens` deltas flush on a timer (`last_flush`) — non-streaming mode should still buffer
  `text` from the final `done` path rather than concatenating deltas, to avoid missing flushes.