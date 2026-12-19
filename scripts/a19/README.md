# A19 Paperclip lab operations

This directory stores reusable operational scripts for the Windows PowerShell 5.1 A19 Paperclip lab. Do not rely on chat history as the only copy of a working procedure.

## Current baseline

- Repository: `LookInRadius/paperclip`
- Lab branch: `lab/base-2026.1214.0`
- Test app: `paperclip-a19-test-app`
- Test PostgreSQL: `paperclip-a19-test-pg`
- App network: `paperclip-a19-test-net` (internal)
- Persistent volumes: `paperclip-a19-test-home`, `paperclip-a19-test-pgdata`
- Local access: `http://127.0.0.1:13100`
- Paperclip image: `paperclip:a19-test-b46478882-wiki`
- Paperclip commit: `b46478882c87a8ba5e9b6f8b44761c9fa766019f`

## Verified findings

- PostgreSQL readiness probe passed.
- Paperclip health endpoint returned `status=ok`, authenticated/private mode, bootstrap ready.
- PostgreSQL dump and Paperclip home TAR backup were created and validated on 2026-12-19.
- Bubblewrap binary exists in the image at:
  `/app/node_modules/.pnpm/@openai+codex@0.170.0-linux-x64/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/codex-resources/bwrap`
- G5.17 full sandbox smoke test passed with a custom seccomp profile: user/PID/network/IPC/UTS namespaces, read-only root, writable /tmp bind, and read/write checks.
- G5.17 is a sandbox prerequisite test; it does **not** prove that a full Paperclip Codex task succeeds.
- Do not use `dangerouslySkipPermissions`; Paperclip Runner explicitly rejects it.
- Do not use privileged mode or weaken seccomp globally.
- Responses Sidecar source was copied from the running container and SHA256-verified locally on 2026-12-19:
  `ECEC31CBB1A2E9D02F97CDC056545832189E599BB92A1FD3726D064AFA059074`.
- Sidecar functional smoke test passed on 2026-12-19: `GET /v1/models` returned `gpt-5.6-sol`; `POST /v1/responses` returned the expected fixture response. Result: `PASS_A19_SIDECAR_FUNCTIONAL`.
- Sidecar currently shares the Paperclip app network namespace. Replacing the app changes its container ID and requires planned Sidecar reattachment.
- G5.27 read-only readiness capture passed. The DPAPI bundle was successfully decrypted by the operator; it contains the full App, Sidecar, and PostgreSQL inspect records.
- G5.28 image comparison passed: App image ID, Entrypoint, and Cmd match the running container exactly. App binds `127.0.0.1:13100:3100`, uses `paperclip-a19-test-net`, and mounts `paperclip-a19-test-home` at `/paperclip`.
- G5.29 host-config audit passed. App uses private IPC and private cgroup namespace, 64 MiB shm, default seccomp currently (no SecurityOpt), no added/dropped capabilities, and no restart policy. Sidecar uses `no-new-privileges`, drops ALL capabilities, is non-privileged, and shares App network namespace. Preserve these exact restrictions when recreating Sidecar.
- The original G5.13 `unshare` and `clone` masked-argument rules were recovered from PowerShell history on 2026-12-19.
- G5.21 also added allow rules for `mount`, `umount2`, and `pivot_root`. The reconstructed profile produced the exact audited SHA256 `F0F97530C791C518AB96795145075C969A6FA5F500F8AB259E2005474A169FCF`; operator reported `PASS_A19_G521_PROFILE_RECONSTRUCTION`. G5.38 subsequently proved Docker accepts the inline profile and activates seccomp mode 2 in a disposable process. This does not yet prove the live Paperclip App or full Codex task path.

## Operational rules

1. Store reusable scripts here before asking the operator to run them.
2. Scripts must be complete, single-block PowerShell 5.1 compatible, and safe to rerun where practical.
3. Never print API keys, passwords, tokens, or full connection strings.
4. Never remove or recreate PostgreSQL or Paperclip volumes as part of an app-container change.
5. Do not restart SPBOKS, portal, demo, or unrelated containers.
6. Do not recreate the app until its complete current configuration, mounts, network, environment, and rollback plan are captured.
7. Keep backup artifacts outside the repository. Never commit database dumps, volumes, secrets, or local config.
8. Clearly label scripts as verified, unverified, or experimental. Never describe a saved script as tested until the operator reports a successful run.

## Scripts

- `Test-A19CodexSandbox.ps1` — isolated Bubblewrap/seccomp prerequisite smoke test.
- `Test-A19ResponsesSidecar.ps1` — functional GET /v1/models and POST /v1/responses fixture smoke test; PASS reported on 2026-12-19.
- `Get-A19CodexContainerPreflight.ps1` — read-only, sanitized inventory of the app container and search for the previously audited seccomp profile hash; PASS reported on 2026-12-19, profile file not found.
- `Restore-A19CodexSeccompProfile.ps1` — reconstructs the G5.21 profile from the pinned Moby default profile and recovered rules; writes only to TEMP, changes no Docker resources; operator reported exact SHA256 match on 2026-12-19.
- `Get-A19G527ChangeReadiness.ps1` — read-only capture of app, Responses Sidecar, and PostgreSQL Docker inspect records; stores full inspect data encrypted with Windows DPAPI for the current user and writes a sanitized summary. PASS reported on 2026-12-19.
- `Get-A19G527RecreatePlan.ps1` — read-only analysis of the DPAPI bundle, showing recreate-relevant Docker settings while suppressing environment-variable values. Operator independently inspected the relevant decrypted settings.
- `Get-A19G530TransactionPlan.ps1` — read-only preflight of the fixed A19 container identities, profile/source hashes, network, ports, and persistent volumes; prints proposed transaction sequence only. No Docker mutations. G5.30 JSON parsing was corrected to assign `ConvertFrom-Json -InputObject` directly (avoids PS 5.1 pipeline array enumeration) and includes a synthetic three-record parser self-test. Operator reported `PASS_A19_G530_PLAN_PREFLIGHT` with all 18 checks passing on 2026-12-19.
- `Get-A19G531AppRestoreAudit.ps1` — read-only audit of the full App restore configuration stored in the DPAPI bundle. Prints counts and SHA256 fingerprints, never environment values or secrets; no Docker calls or mutations. Operator reported `PASS_A19_G531_RESTORE_AUDIT` with all 18 checks passing on 2026-12-19. Environment count 24; labels count 0; configuration fingerprints recorded in the operator output.
- `Get-A19G532CreateCompatibility.ps1` — read-only inventory of non-default App Config and HostConfig fields that a replacement-container transaction must preserve. Operator reported `PASS_A19_G532_CREATE_COMPATIBILITY_INVENTORY` on 2026-12-19. Non-default fields include App Config `Hostname, ExposedPorts, Env, Cmd, Image, WorkingDir, Entrypoint`; HostConfig `Binds, LogConfig, NetworkMode, PortBindings, RestartPolicy, ConsoleSize, CgroupnsMode, IpcMode, ShmSize, Runtime`. `ConsoleSize` is inactive because TTY is false; env count 24, labels 0, mounts 1.

## G5.34 transaction design

- `A19-DockerEngine.ps1` — low-level Docker Desktop named-pipe HTTP transport for Windows PowerShell 5.1. Defines request/response functions, bounded response size, JSON conversion, and `/​_ping` API-version negotiation. NamedPipeClientStream on .NET Framework does not support synchronous ReadTimeout/WriteTimeout; only pipe connection timeout is enforced. Use only bounded, known endpoints until asynchronous response timeout support is added. Importing it performs no requests or mutations. Static review only; not yet operator-tested, and not a transaction runner.

- `A19_G534_TRANSACTION_DESIGN.md` — consolidated transaction design. It records why Docker CLI `--entrypoint` is insufficient for preserving the audited multi-element Entrypoint and specifies the Docker Engine API approach, rollback order, immutable resources, and final acceptance gate. Design only; no Docker mutations.

## Next acceptance gate

The G5.30–G5.33 gates are operator-confirmed. G5.33 reported `Hostname=3a1bbe03ec63` (Docker-generated short-ID default), `Runtime=runc` (default), `TTY=False`, and `ConsoleSize=58x171` (inactive because TTY is disabled); all five corrected checks passed. G5.33 script commit: `3496ab51dc784b2079f92e4a25b04632be5ca40a`.

Do not treat the read-only audits as proof that a replacement can be created safely. The transaction implementation must map the actual Docker inspect data to Docker create options, including the `HostConfig.Binds`/`Mounts` representation, log driver/options, restart policy, published port, network mode, IPC/Cgroup namespace, shm size, runtime, exact image ID, all 24 environment entries, entrypoint and command. Omit Docker-generated hostname and inactive console size; retain `runc` and all relevant non-default options. Sidecar must be recreated from the verified source with its original environment/config, `user=node`, `CapDrop=ALL`, `no-new-privileges`, and `network=container:<new-app-id>`.

The transaction runner must have a non-mutating plan mode by default and a separate explicit execution switch. Before mutation it must re-inspect and compare the live containers against the approved identities; retain both old App and old Sidecar as stopped rollback containers; stop old Sidecar before App; create and health-check new App; create/copy/start and functionally check new Sidecar; then run the real Paperclip Codex task. On failure it must remove only the failed replacements and restore the old App and Sidecar. Never remove/recreate PostgreSQL, the Docker network, or either persistent volume.

After the App is recreated with the exact profile and health is confirmed, run one real Paperclip task through the Codex provider and verify:
- session creation succeeds;
- `AGENTS.md` is read;
- a harmless test file is written in the task workspace;
- the task completes and its result is persisted in Paperclip.

Only then mark the Codex sandbox integration as working.
\n- `Get-A19G533RuntimeFieldAudit.ps1` — focused read-only audit of `Hostname`, `Runtime`, `Tty`, and `ConsoleSize`. Initial assertion corrected: console size is inactive when TTY is disabled; hostname matching the container short ID is Docker's generated default; `runc` is the default runtime. Operator reported `PASS_A19_G533_RUNTIME_AUDIT` with all 5 checks passing on 2026-12-19. Commit `3496ab51dc784b2079f92e4a25b04632be5ca40a`.

## A19 G5.30–G5.33 acceptance and next action

Operator-confirmed gates:
- G5.30: all 18 preflight checks PASS.
- G5.31: all 18 restore-audit checks PASS; 24 environment entries; zero labels.
- G5.32: create compatibility inventory PASS; one persistent App mount; `ConsoleSize` flagged for semantic review.
- G5.33: all 5 runtime-field checks PASS; `TTY=False`, so `ConsoleSize=58x171` is inactive; `Hostname` is Docker-generated short container ID; runtime `runc` is default.

Decision: stop creating serial diagnostic epochs. The next engineering artifact should be one consolidated, reviewable transaction runner with a dry-run plan, explicit operator confirmation before any mutation, preservation of old App for rollback, no PostgreSQL/network/volume recreation, health gates, and a tested rollback path. Do not execute mutations until that single script has been statically reviewed and its exact operations and recovery conditions are presented to the operator.\n
- `Test-A19DockerEngineTransport.ps1` — G5.35 read-only transport smoke test. Operator reported `PASS_A19_G535_TRANSPORT_SMOKE` on 2026-12-19: `/_ping` and `/version` succeeded; Engine API 1.55, Docker Engine 29.7.2, OS linux. No container data read and no Docker mutations. The initial unsupported synchronous pipe timeout setters were removed in commit `6480401072ba53223dec7a336991d1de8780fd81`. Connection timeout is enforced; response-read timeout is not implemented.

- `A19_G536_PLAN_STAGE_CONTRACT.md` — defines the non-mutating live Plan stage and in-memory create-payload preparation. Seccomp delivery uses inline JSON in `HostConfig.SecurityOpt`, read on the Windows client and sent to the daemon; no Windows path is sent.

- `Invoke-A19G536Plan.ps1` — G5.36 read-only live Plan stage. Decrypts the approved DPAPI snapshot in memory, GET-inspects only the three pinned container IDs, compares restore-critical App/Sidecar fields, validates the profile and prepares inline seccomp JSON in memory. Sends no mutating Docker API methods.


## G5.36 seccomp delivery correction

- Docker CLI reads a custom seccomp profile on the Windows client and sends the JSON contents in `HostConfig.SecurityOpt` as `seccomp=<profile-json>`; it does not require the Linux daemon to open the Windows path. The same inline form is used by Moby when constructing custom seccomp options. See Docker docs and CLI/Moby implementation references in the engineering notes.
- `Invoke-A19G536Plan.ps1` now validates the local profile JSON and prepares the inline option in memory, reporting only byte count and SHA256. This remains Plan-only: no create/start request is sent, and no claim is made that the profile is active until a controlled container create and runtime verification succeed.

- `Invoke-A19G537PayloadPlan.ps1` — G5.37 read-only App create-payload builder. Reads the DPAPI snapshot and live-inspects only the pinned App, constructs a reviewed Config/HostConfig/NetworkingConfig payload in memory, inserts compact inline seccomp JSON in `HostConfig.SecurityOpt`, rejects unknown non-default HostConfig fields, and emits only fingerprints/counts. Sends GET only; never prints payload, Env values, profile JSON or secrets. App-only: Sidecar payload is deferred until the replacement App ID exists. Operator run pending.

## G5.36 acceptance

Operator reported `PASS_A19_G536_INLINE_SECCOMP_PLAN` on 2026-12-19: all live/snapshot identity and restore checks passed; seccomp profile hash and JSON validation passed; inline `HostConfig.SecurityOpt` value prepared in memory (47,173 UTF-8 bytes), with no Docker mutations. The profile has not yet been applied to a created container.

## G5.37 payload planning

- `A19_G537_CREATE_PAYLOAD_BUILDER_DESIGN.md` specifies a read-only create-payload builder and fail-closed handling of unknown non-default fields.
- `Invoke-A19G537PayloadPlan.ps1` constructs the App create body in memory only. It deliberately omits Docker-generated Hostname and inactive ConsoleSize, preserves Entrypoint/Cmd as arrays, uses the exact immutable image ID and existing network/bind/port settings, and does not create or start anything. Static review only; operator run pending.


G5.37 review note: first operator run identified `MaskedPaths` and `ReadonlyPaths` in inspect `HostConfig`. These are daemon/runtime metadata, not create-request settings. The builder now requires snapshot/live presence parity, array-of-string types and exact equality, reports counts only, and omits both from the create body. `ConsoleSize` remains omitted only when `Tty=false`. Updated script commits: `e80a696`, `0a611fe`; design clarification: `3dc51d0`. Retest pending.


## G5.37 operator acceptance and follow-up

Operator reported `PASS_A19_G537_APP_PAYLOAD_PLAN` on 2026-12-19. Runtime metadata `MaskedPaths` (12 entries) and `ReadonlyPaths` (5 entries) were verified and omitted; inactive `ConsoleSize` was omitted; all App payload checks passed. Payload fingerprint: `775DB21F32EFECA4EE09A6915C15E4DF647B96ADCCBEC33860E7AB8C126A9E34` (13,647 UTF-8 bytes). No create request was sent and Docker was not mutated.

A final static-review hardening was added after acceptance: the builder now also rejects unknown non-default Config fields and omits `Config.Hostname` only when it exactly matches the old container's generated 12-character ID prefix. Any other non-default hostname blocks the plan. Script commit: `0a96f58`; contract commit: `3aa6b72`. Operator rerun is required to validate this additional guard before payload freeze.


## G5.38 disposable seccomp proof

- `A19_G538_DISPOSABLE_SECCOMP_PROBE.md` defines the isolated proof. `Test-A19G538SeccompProbe.ps1` defaults to Plan-only. Execution requires `-Execute -ApprovalToken A19-G538-DISPOSABLE-ONLY`.
- The probe uses the pinned image, `NetworkMode=none`, no mounts, no published ports, no environment variables/secrets, user `node`, `CapDrop=ALL`, read-only rootfs, 256 MiB memory and 64 PID limit. The disposable probe tests seccomp only; `no-new-privileges` remains a separate existing Sidecar restriction and is not included in this probe. It runs only a Node check that exits 0 when `/proc/self/status` reports `Seccomp: 2`.
- Before and after execution it verifies the pinned App, Sidecar and PostgreSQL IDs remain running. It verifies the probe's exact `SecurityOpt` fingerprint, image, network and zero mounts, then removes only the owned probe container. No network or volume is created or modified.
- Docker Engine helper limitation remains: connection timeout is enforced; synchronous response-read timeout is not implemented. The probe uses only bounded known endpoints and a 30-second process poll.
- G5.38 script commits: `c1cdf72` initial, `ae3d761` bounded poll/resource limits, `a2cb625` live baseline guards, `5f84fb9` post-cleanup baseline recheck. Design commit: `e4c3742`. Static review complete; operator Plan run and explicit execution approval pending.

## G5.37 final payload guard

The final Config/Hostname guard was operator-run and accepted in the final G5.37 rerun recorded above. The App payload is frozen at the accepted fingerprints; subsequent transaction preparation must still revalidate live state immediately before mutation.

G5.38 static review correction: the Node probe's `/proc/self/status` parser now uses the correct JavaScript whitespace/digit regex. Commit `8c93761`. Operator Plan run pending; no Docker mutations have been performed by this work.

G5.38 final static-output correction: Plan mode and Execute mode are now labeled separately; `DOCKER_MUTATIONS=NONE` is emitted only in Plan mode. Commit `17e8a4d`.


## G5.37 final payload freeze and G5.38 Plan acceptance

Operator reran G5.37 after the Config/Hostname guard was added and reported `PASS_A19_G537_APP_PAYLOAD_PLAN`. The final payload fingerprints match the previously reviewed values: Config `5E56151366476EAE6DAC4CA14D44C1CBDE154D0D34D2BD407E35304CF5DA1C5A`, HostConfig `111596515F0FDDCBA7F291F77060DC3F8F810FB9A6D5E45699056D957AB3C54C`, NetworkingConfig `48A6300A047F3B529B2E3ADF44ED8B2E9A3F5047534AEC9C21B434BC82DA`, create body `775DB21F32EFECA4EE09A6915C15E4DF647B96ADCCBEC33860E7AB8C126A9E34` (13,647 bytes). Generated Hostname omission, runtime metadata omission, inactive ConsoleSize omission, and zero unknown non-default fields all passed.

Operator reported `PASS_A19_G538_PLAN_ONLY`. The disposable probe plan uses the pinned image, no network/mounts/ports/secrets, user `node`, dropped capabilities, `no-new-privileges`, read-only rootfs, 256 MiB memory and 64 PID limit. Profile hash validated; SecurityOpt fingerprint `E2CA48E21ED1357356D35D4C3E33BF6B36229ED75D313E97BF401D10717B77BE`; create body fingerprint `8BF0307A3B6930C115082EBE9E01F0F71E37BC21A857A4B03CD766B466D77374` (12,285 bytes). No Docker mutation occurred. The next step is the one controlled disposable-probe execution, requiring explicit operator approval. Do not start the App/Sidecar transaction until the probe passes and its cleanup plus App/Sidecar/PostgreSQL post-checks are confirmed.

G5.38 cleanup safety hardening: the probe now recovers a possibly-created container by its fixed name if the create response is lost before its ID is parsed. It verifies the ownership label, pinned image and full ID before deleting; otherwise it leaves the container untouched. Script commit `6864e42`; probe note commit `eee957e`. This is a static code change only. Operator should rerun Plan mode from this commit; no Docker mutations have been performed.

G5.38 operator run found a PowerShell parser error in the cleanup-recovery block: the container-ID regex line had been split and trailing script lines were embedded inside it. Repaired the block, re-read the committed source around the entire `finally` section, and confirmed the expected braces/lines are restored. Fix commit `9a884a2`. This was a script-source defect only; no Docker command or mutation was performed. Rerun a parse-only check before Plan or Execute.


G5.38 operator parse acceptance: operator ran the PowerShell 5.1 parser against the repaired script and reported `RESULT=PASS_A19_G538_PARSE`. Static review then removed the unnecessary TTY allocation (`Tty=false`) and changed the success label to accurately state that process exit code zero is the assertion that `/proc/self/status` reported `Seccomp: 2`; the script does not capture stdout. Latest script commit: `bd659b5`. Static repository checks confirm pinned profile hash, explicit Execute/token gate, no network/mounts, ownership-checked cleanup, and baseline checks. No Docker mutations were performed. Before the disposable probe is executed, operator must download this latest script and explicitly authorize the execution command.


G5.38 execution result: Docker accepted create (`PROBE_CREATE=PASS`) but returned HTTP 500 on start. The `finally` path confirmed `PROBE_CLEANUP=PASS` and rechecked the original App, Sidecar and PostgreSQL identities/running states (`APP_SIDECAR_POSTGRES_UNCHANGED=LIVE_PREFLIGHTED_AND_RECHECKED`). No persistent volumes, network, or existing containers were changed. The previous script reported only the HTTP status, discarding Docker's useful `message`. Updated it to print the bounded Docker start error message (max 1,600 chars, line breaks normalized) before failing, while still running ownership-checked cleanup. Commit `a02e3cc`. Next operator run should use the updated script and will expose the actual OCI/seccomp cause. Do not modify the App transaction plan until the error is identified.


G5.38 diagnosis and API payload correction: operator's second Execute attempt returned `Decoding seccomp profile failed: invalid character 'n' after top-level value`. The error is consistent with the separate `no-new-privileges` security option being mishandled/concatenated in the seccomp option decoding path; the seccomp profile itself remains hash-verified. Corrected the probe to send exactly one `SecurityOpt` entry (`seccomp=<compact JSON>`) and set `HostConfig.NoNewPrivileges=true` as its dedicated Docker Engine API boolean field. Added an inspect assertion for `HostConfig.NoNewPrivileges`. This avoids combining two distinct security controls in the SecurityOpt list and preserves both controls. Script commits: `2bb5060` (payload separation), `a48345c` (inspect assertion). No Docker API calls or mutations were performed by this source update. Operator must download and run Plan-only before any further Execute attempt.


G5.38 result clarified: the disposable container started successfully with the pinned seccomp profile, and the script reached the post-exit inspect checks; cleanup and App/Sidecar/PostgreSQL baseline recheck passed. The failure was the added assertion against `HostConfig.NoNewPrivileges`, a field not reflected by Docker's inspect API. Corrected the API payload to represent both security controls as separate entries in the supported `HostConfig.SecurityOpt` array: `seccomp=<compact JSON>` and `no-new-privileges=true`. The inspect check now verifies the second exact entry instead of a nonexistent HostConfig boolean. Script commit `0383c8c`. This correction has not yet been run by the operator; Plan-only is required before another Execute. No existing containers or persistent volumes were changed.


G5.38 third Execute diagnosis: adding `no-new-privileges=true` as a second SecurityOpt entry reproduces `Decoding seccomp profile failed: invalid character 'n' after top-level value`. The prior attempt with seccomp as the sole SecurityOpt entry successfully started the probe (`PROBE_START=PASS`), then failed only a separate inspect assertion for a HostConfig boolean. Therefore seccomp delivery itself is proven to start when it is the only SecurityOpt entry. Re-scoped G5.38 to test only seccomp, removing the unrelated NNP option/assertion from this disposable probe. This does not weaken the existing Sidecar configuration, which independently already has `no-new-privileges`; the App restore plan will preserve its own reviewed security settings. Script commit `a1c9aa5`. No Docker mutations were performed by this source update. Operator should rerun Plan-only, then Execute once to obtain the definitive seccomp process assertion and cleanup result.


## G5.38 final operator acceptance

Operator reported `PASS_A19_G538_SECCOMP_PROBE`. The disposable container was created and started; Inspect verified the pinned image, exact single-entry seccomp SecurityOpt, no network and no mounts. The Node process exited 0, which the probe code permits only when `/proc/self/status` reports `Seccomp: 2`. The temporary container was removed, and the original App, Sidecar and PostgreSQL pinned IDs/running states were rechecked unchanged. Persistent volumes were out of scope and untouched. This closes the isolated seccomp-delivery/runtime proof. It does not yet prove the full Paperclip Codex task path. Next deliverable: one consolidated transaction runner implementing the already-approved G5.34 design; do not add more serial diagnostic epochs.


## G5.38 final acceptance (2026-12-19)

Operator reported `PASS_A19_G538_SECCOMP_PROBE`. The disposable container was created and started; Inspect verified the pinned image, exact single-entry seccomp SecurityOpt, no network and no mounts. The Node process exited zero only when `/proc/self/status` reported `Seccomp: 2`. The probe was removed and the original App, Sidecar and PostgreSQL identities/running states were rechecked unchanged. The probe intentionally tests seccomp only; it does not test `no-new-privileges`. The existing Sidecar's `no-new-privileges` and `CapDrop=ALL` remain mandatory restore settings.

## G5.39 — consolidated App/Sidecar transaction

Status: implementation not yet executed; no existing container has been modified.

The next artifact is one PowerShell 5.1 transaction runner with Plan-only as the default. It must prepare App and Sidecar payloads in memory from the DPAPI snapshot and live inspect records, compare all restore-critical data, and reject unknown non-default fields. The App gets exactly one custom SecurityOpt entry (`seccomp=<compact JSON>`). Do not combine `no-new-privileges` into the App's seccomp option: G5.38 showed Docker's decoder rejects that combined form. Preserve the Sidecar's existing `no-new-privileges` as its own original setting.

Execution must require both an explicit switch and a distinct transaction approval token. It must revalidate all three pinned container IDs immediately before mutation; stop Sidecar then App; retain both old containers under rollback names; create/start/health-check the replacement App; create the replacement Sidecar attached to `container:<new-app-id>`; copy the SHA256-pinned source; start it and run the existing functional smoke test. PostgreSQL, the existing internal network, and both persistent volumes are immutable throughout.

Rollback must be state-aware and idempotent: remove only replacement containers whose ownership labels and full IDs prove they belong to this transaction; restore old App name and start state; recreate or restore Sidecar against the original App network namespace; then verify the original App/Sidecar/PostgreSQL IDs and health. Never delete the old rollback containers as part of this transaction. Keep execution disabled until the complete runner, its payload allowlists, and every failure boundary receive static review. The real Codex task acceptance remains a separate final gate after App/Sidecar recovery succeeds.


## G5.40 — local Qwen4 model investigation queued

Added `A19_G540_LOCAL_MODEL_ASSESSMENT.md` for `Qwen4-35B-A3B-UD-IQ3_S.gguf` from Unsloth. The candidate is approximately 29.8 GB and uses Qwen4 MoE (about 3B active parameters), but the active-parameter count is not the memory footprint. The investigation will check GGUF mmap, partial GPU offload, and lazy SSD-backed PLE/ngram loading in a compatible Qwen4 runtime. Host constraints recorded: Ryzen 5 7600X, 32 GB RAM, RTX 3060 12 GB VRAM. Hybrid execution is technically plausible, but RAM headroom and throughput are unproven. No download, installation, Ollama changes, Paperclip changes, or Docker mutations have been made.
