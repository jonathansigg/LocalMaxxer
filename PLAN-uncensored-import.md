# Plan: Uncensored Qwen4 (qwen4exp) model import

Goal: point the LocalMaxxer engine at uncensored Qwen4 GGUFs (SC117 / Abiray / AtomicChat),
same arch (`qwen4exp`) the engine already runs.

## ⚠ Rules
- DO NOT start the app or load models — the user's app is running with a model; no RAM/VRAM for a second one.
- All testing is done BY THE USER. Ask them before requesting a test.

## 1. Engine: load model by path
- [ ] `engine/src/runtime.rs`: `find_variant` accepts an explicit GGUF path (bypass catalog dir search)
- [ ] `engine/src/main.rs`: `load()` handles ids like `local:<path>` (metadata from GGUF, not catalog)
- [ ] Verify by code review: SC117 files load via existing qwen4exp path (identical except 78 tensors)

## 2. Engine: registry for imported models
- [ ] Dynamic model registry (JSON file in models dir): id, path, display name, arch, context, layers
- [ ] `catalog.rs`: merge registry into model list served to app (`/v1/models`, `hello.downloaded`)

## 3. App: IPC + main process
- [ ] `lmx:importModel`: pick file via dialog → inspect GGUF (arch check, split shards, sha256) → register
- [ ] Checksum allowlist for known uncensored builds (Strata's pinned hashes as default)
- [ ] Remove/relax MoE gate only for known-good local imports (keep it for hub downloads)

## 4. App: UI
- [ ] "Use local model" entry in model picker (Strata-style: browse → inspect → name → use)
- [ ] Show imported models alongside built-ins; delete only unregisters (never deletes files)
- [ ] Memory/VRAM estimate from GGUF metadata (reuse tuner Budget)

## 5. Optional: direct download of uncensored Qwen4 builds
- [ ] Hub entry for SC117 + Abiray repos (Apache-2.0) with pinned revisions/sha256
- [ ] Reuse existing Downloads machinery (shards, verify, resume)

## 6. Testing (BY USER ONLY)
- [ ] IQ2_S abliterated (13.4 GB) on 60 GB RAM / 8 GB GPU: load, generate, speed
- [ ] Split shard handling (00001-of-00002 + PLE shard 2)
- [ ] Reimport/renumber, missing file → clean error

## Out of scope (needs separate work)
- Dense (Llama/Mistral) uncensored models — engine has no dense GPU path
- Non-qwen4exp archs (llama, mistral, etc.)