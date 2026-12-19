# A19 G5.34 — consolidated transaction implementation design

Status: engineering design; no Docker mutations performed.

## Decision

Do not implement the App replacement with a sequence of ordinary `docker create` CLI flags. The audited App has a multi-element Entrypoint:

```text
/usr/bin/tini
-s
--
docker-entrypoint.sh
```

Docker CLI's `--entrypoint` accepts a single executable string, not the original Entrypoint array. Flattening it into a shell command or changing Entrypoint/Cmd would produce a different container configuration and would weaken the restore claim. The transaction must use the Docker Engine create API (or another mechanism proven to preserve the exact arrays).

The App's effective process is not enough: the goal is to preserve the audited container configuration and add the explicit seccomp profile.

## Confirmed baseline (operator output, 2026-12-19)

- App, Sidecar and PostgreSQL are running with the audited container IDs.
- App image ID, Entrypoint, Cmd, working directory, network, published port and persistent volume are identified.
- App configuration contains 24 environment entries and no labels.
- App HostConfig uses private IPC and cgroup namespaces, 64 MiB shared memory, default runtime `runc`, no restart policy, and JSON-file logging.
- App's `TTY=false`; the captured ConsoleSize is inactive and must not be replayed as an active setting.
- App Hostname equals its short container ID and is Docker-generated; do not pin it to the old ID.
- Sidecar source SHA256: `ECEC31CBB1A2E9D02F97CDC056545832189E599BB92A1FD3726D064AFA059074`.
- Seccomp profile SHA256: `F0F97530C791C518AB96795145075C969A6FA5F500F8AB259E2005474A169FCF`.
- Sidecar must retain `user=node`, `CapDrop=ALL`, `no-new-privileges`, and network namespace `container:<new-app-id>`.

## Transaction architecture

One PowerShell 5.1 entrypoint, with Plan as the default and Execute requiring an explicit switch plus an exact confirmation token.

1. Decrypt the DPAPI bundle in-process; never print or persist plaintext inspect data.
2. Validate the three container IDs, running state, image IDs, App network/port/volume, Sidecar source/profile hashes, and the protected backup directory.
3. Re-inspect all three live containers immediately before mutation and compare their identities and restore-critical fields with the approved DPAPI snapshot. Abort on drift.
4. Build the Docker Engine create payloads from explicit allowlists. Preserve App Config arrays (especially Entrypoint and Cmd), all 24 Env values, ExposedPorts, WorkingDir, image ID, bind/mount, port binding, network, log config, restart policy, IPC/Cgroup namespaces and shm size. Add only the audited seccomp profile. Omit generated Hostname and inactive ConsoleSize.
5. Build the Sidecar create payload from its captured Config/HostConfig, retaining its original process, environment, user and security restrictions; attach it to the new App network namespace.
6. Plan output prints operation names, resource names, non-secret settings, and hashes only. It never prints environment values, labels, or credentials.
7. Execute stops Sidecar then App, renames both old containers to unique rollback names, and leaves them stopped and intact. PostgreSQL, network, and volumes are never stopped, removed, or recreated.
8. Create/start App, wait for the verified Paperclip health endpoint, then create/copy/start Sidecar and run the existing functional smoke test.
9. On any failure, remove only newly created failed containers, restore old App name/start state, then restore old Sidecar name/start state. Preserve rollback containers until the real Codex task is accepted.
10. After successful health and Sidecar checks, stop before claiming the integration works. A real Paperclip Codex task must still prove session creation, AGENTS.md read, harmless workspace write, completion and persistence.

## Implementation gate

The transaction runner must use the Docker Engine API over Docker Desktop's Windows named pipe, or another verified API client, so JSON arrays and nested HostConfig fields are preserved. Do not substitute a shell wrapper for the audited Entrypoint.

Before Execute is enabled, statically review:
- API version negotiation and named-pipe transport;
- create payload allowlists against the captured inspect schema;
- secret-safe temporary-file handling (prefer no plaintext env file);
- idempotent cleanup and rollback at every failure boundary;
- exact health endpoint and Sidecar smoke-test reachability;
- no operation against PostgreSQL, the internal network, or persistent volumes.

## Acceptance

No further serial read-only epochs are required for G5.30–G5.33. The next deliverable is the consolidated runner and its static review. Execute remains disabled until that review is complete and the operator explicitly approves the transaction.
