# A19 G5.39 — consolidated App/Sidecar transaction

Status: implementation contract and review checklist. No Docker mutations.

## Accepted prerequisites

- G5.35: Docker Engine named-pipe transport tested against Engine API 1.55 / Docker 29.7.2.
- G5.36: live/snapshot identity and restore-critical checks passed.
- G5.37: App create payload passed the operator plan, including all 24 environment entries, exact Entrypoint/Cmd arrays, existing bind/network/port and private IPC/cgroup/shm settings.
- G5.38: disposable container accepted the pinned inline seccomp profile, started, and ran with `Seccomp: 2`; cleanup and App/Sidecar/PostgreSQL post-checks passed.

The G5.38 probe tests seccomp only. The App payload must use exactly one SecurityOpt entry: `seccomp=<compact JSON>`. Do not append `no-new-privileges=true` to that array: this produced Docker's seccomp decoder error. Sidecar's original `no-new-privileges` remains a separate required setting and must be preserved unchanged.

## Immutable resources

The transaction must never stop, rename, recreate, remove, or otherwise mutate:

- `paperclip-a19-test-pg`;
- `paperclip-a19-test-net`;
- `paperclip-a19-test-home`;
- `paperclip-a19-test-pgdata`.

The PostgreSQL container ID and running state are checked before and after each mutation phase.

## Transaction state machine

1. **Preflight (GET only).** Decrypt the DPAPI snapshot in process; inspect the exact pinned App, Sidecar and PostgreSQL IDs; require all three running; compare snapshot/live restore-critical fields; verify profile and Sidecar source SHA256; verify App bind, port, network and volume; verify Sidecar `user=node`, `CapDrop=ALL`, `no-new-privileges`, and current `container:<old-app-id>` network mode. Fail closed on drift or unknown non-default fields.
2. **Prepare (no Docker mutation).** Build App and Sidecar create payloads in memory. Preserve JSON arrays. App uses the exact pinned image ID and existing network endpoint configuration, with only the approved seccomp change. Sidecar payload preserves its inspected image/config/host restrictions but changes only its container-network target to the new App ID. Print hashes/counts, never environment values or secrets.
3. **Approval gate.** Default Plan mode. Execute requires an explicit switch and a transaction-specific exact token. Re-run preflight immediately before the first mutation. Require unique transaction-owned replacement names to be absent.
4. **Quiesce.** Stop old Sidecar, then old App. Rename both to transaction-specific rollback names. Keep them stopped and intact. PostgreSQL remains running.
5. **Replace App.** Create the replacement App with the prepared Docker Engine API body. Verify returned full ID and transaction ownership label. Start it. Poll bounded health endpoint until ready or timeout. Inspect and verify image, Entrypoint/Cmd, environment fingerprint, mount, network, published port, private IPC/cgroup, shm, and exact seccomp SecurityOpt.
6. **Replace Sidecar.** Create it with the original inspected image and reviewed config, attached to `container:<new-app-id>`; preserve `user=node`, `CapDrop=ALL`, and its original `no-new-privileges` option. Copy the SHA256-pinned source into the expected path, verify the in-container bytes if possible, start it, and run the existing `/v1/models` plus bounded `/v1/responses` fixture check.
7. **Commit point.** Verify App health, Sidecar functional smoke test, PostgreSQL identity/running state, network and named volumes unchanged. Keep rollback containers. Do not remove them until a separate real Codex task proves session creation, `AGENTS.md` read, harmless workspace write, completion and persistence.
8. **Rollback on any failure.** Stop only transaction-owned replacements. Inspect ownership label, full ID and expected image before removing a replacement; never delete an unverified resource. Restore old App name and start it. Recreate/restore Sidecar against the old App ID, preserving its original security options, then start and functionally verify it. Recheck all three original IDs and PostgreSQL state. If ownership cannot be proven or rollback fails, stop and report exact resource IDs for manual recovery; do not broaden cleanup.

## Required implementation safeguards

- Docker Engine API only for create/start/stop/rename/remove; no CLI flattening of Entrypoint arrays.
- API version must be exactly 1.55. All API paths are fixed or strictly encoded IDs/names.
- No plaintext DPAPI bundle, environment file, profile file, or secret is written to disk by the runner. Profile and Sidecar source are read locally and their bytes held in memory where practical.
- Every created replacement receives a transaction ownership label. Cleanup requires label + full ID + expected image identity.
- Never use force-remove on old rollback containers. Never use volume-removal flags.
- Every state transition is recorded to console using non-secret identifiers and hashes.
- Transport has connect timeout but no synchronous response-read timeout. Use bounded known endpoints only; this remains a documented operational limitation.
- Any unknown non-default App/Sidecar Config or HostConfig field blocks Execute until explicitly reviewed and mapped.
- Health and Sidecar smoke-test failure triggers rollback, not partial success.

## Review checklist before enabling Execute

- [ ] App create payload exactly matches the accepted G5.37 fingerprint except the transaction ownership label and the approved seccomp SecurityOpt.
- [ ] Sidecar payload field allowlists match the actual snapshot; no unreviewed non-default field is dropped.
- [ ] Sidecar source copy target, entrypoint and command are confirmed from inspect data.
- [ ] Old App/Sidecar rename and restore-name behavior is tested against Docker Engine API 1.55.
- [ ] Failure injection is covered at every point after stop, rename, create, start, health check, source copy and functional test.
- [ ] Rollback never touches PostgreSQL, network or persistent volumes.
- [ ] PowerShell 5.1 parser passes.
- [ ] Plan mode reports GET-only and zero mutation methods.
- [ ] Execute remains blocked until operator explicitly approves the exact reviewed transaction.

## Current decision

G5.38 closes the isolated seccomp proof. G5.39 must not be reduced to another chain of one-off diagnostics. Deliver one consolidated runner, statically review it, run Plan-only, present the exact transaction and recovery actions, and only then request explicit operator approval for execution. A successful App/Sidecar replacement still does not equal successful Codex integration until the real task acceptance gate passes.
