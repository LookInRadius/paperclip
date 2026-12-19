# A19 G5.40 — local Qwen4 GGUF assessment

Status: queued for investigation. No model download, installation, or runtime changes performed.

## Candidate

- Exact file: `Qwen4-35B-A3B-UD-IQ3_S.gguf`
- Publisher/quantization: Unsloth Dynamic GGUF, repository `unsloth/Qwen4-35B-A3B-GGUF`.
- Architecture: Qwen4 MoE; approximately 35B core parameters, about 3B active per token, plus the large PLE/ngram embedding table and MTP components.
- Published quantized size: approximately 29.8 GB for UD-IQ3_S.
- Model family supports vision, tool calling and long context, but those features and the full context window must not be assumed to be practical on this host.
- The model requires a recent inference engine with Qwen4 / `qwen4exp` support. Verify the exact supported llama.cpp build and Unsloth runtime at test time.

Sources:
- https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF
- https://unsloth.ai/docs/models/qwen4
- https://github.com/ggml-org/llama.cpp

## Host constraints known at planning time

- CPU: AMD Ryzen 5 7600X.
- System RAM: 32 GB.
- GPU: NVIDIA GeForce RTX 3060, 12 GB VRAM.
- Current local stack: Windows 11 Pro, Ollama, Open WebUI v0.13.5; Paperclip has a local Ollama gateway.
- Previous observation: Qwen2.5 14B used approximately 9.5 GB VRAM at full GPU offload, leaving around 1.08 GB VRAM free. Available system RAM after ordinary working load was reported around 9 GB; remeasure before any test.
- Storage: Samsung 970 EVO Plus 1 TB SSD plus 1 TB HDD.

## Technical premise to verify

The user's understanding is broadly correct, with an important distinction:

1. GGUF weights can be memory-mapped from a local SSD. The entire file does not have to be copied into GPU VRAM at startup.
2. With a compatible llama.cpp-based runtime, selected layers/tensors can be offloaded to the 12 GB GPU while the rest execute on CPU and use system memory.
3. Memory mapping is not the same as keeping all weights permanently on disk. The operating system pages data into RAM as needed and may cache it; active tensors, compute buffers, KV cache, runtime overhead and context still consume RAM/VRAM.
4. Qwen4's large PLE/ngram table is a special case. Some supported runtimes can lazy-load or page this table from SSD rather than making it fully resident in RAM. Verify the exact behavior of this Unsloth UD quant and chosen engine; do not assume ordinary GGUF mmap alone provides this.
5. The 3B active-parameter figure describes compute per token, not total storage. It does not mean the model fits in 3 GB.

## Investigation plan

### Stage 1 — artifact and engine verification (read-only)

- Confirm exact repository file names, shard layout, total download size, checksums and whether the PLE table is a separate GGUF.
- Read the current Unsloth Qwen4 guide and llama.cpp support notes.
- Confirm a Windows-compatible runtime/build with `qwen4exp`, UD-IQ3_S, mmap/lazy PLE and partial GPU offload support.
- Determine whether the runtime can expose an OpenAI-compatible local endpoint suitable for the existing Paperclip Ollama gateway/provider path.
- Do not change the current Ollama model or Paperclip provider.

### Stage 2 — resource estimate

- Measure actual free RAM, VRAM, SSD free space and current background load.
- Estimate model resident set, PLE page cache, CPU/GPU compute buffers and KV cache at small context sizes (start 2K–4K; test 8K only if stable).
- Define a conservative GPU-layer/tensor offload profile that leaves headroom for Windows, Docker Desktop, Open WebUI and Paperclip.
- Confirm whether the PLE table can remain SSD-backed and what latency penalty results.
- Establish minimum free-RAM and free-VRAM abort thresholds before launching.

### Stage 3 — isolated benchmark

- Download only after the artifact and resource checks pass; keep the existing Qwen2.5 14B model intact.
- Use an isolated runtime and a separate local port; do not replace Ollama or the active Paperclip gateway.
- Start with a short context, one concurrent request and a harmless prompt.
- Record cold-start time, warm-start time, tokens/sec, peak RAM, peak VRAM, SSD read activity, page faults, temperature and stability.
- Test one tool-call fixture and one structured-response fixture only after basic generation is stable.
- Stop and clean up only the isolated test runtime and model files if the test is rejected.

### Stage 4 — integration decision

- Compare quality, latency, reliability and resource contention against the current Qwen2.5 14B baseline.
- Determine whether an OpenAI-compatible endpoint can be connected as an additional Paperclip model/provider without disrupting the existing Ollama route.
- Keep as an experimental alternative unless it demonstrates a clear benefit under the actual 32 GB RAM / 12 GB VRAM constraints.

## Initial feasibility assessment

- **VRAM-only load:** not feasible; a 29.8 GB quantized artifact is larger than the 12 GB GPU memory.
- **Hybrid CPU/GPU with disk-backed weights:** technically plausible with a compatible engine.
- **Host RAM:** the main uncertainty. 32 GB total, with historically about 9 GB free during normal work, leaves limited headroom for a model of this size, PLE caching, KV cache and Docker workloads.
- **Expected speed:** not established. Partial CPU execution and SSD paging may make generation slow, even though only around 3B parameters are active per token.
- **Decision:** worth investigating, but do not download or install yet. First establish exact runtime support and measure current memory headroom.

## Safety and change boundaries

- No changes to the working Ollama installation, current Qwen2.5 14B model, Paperclip gateway, Docker containers, networks or volumes during the assessment.
- No automatic model loading at Windows startup.
- No public network binding; any test endpoint must bind to localhost.
- Do not treat successful model loading as proof of acceptable inference speed or Paperclip integration.
