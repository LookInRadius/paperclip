# A19 G5.36 — live inspect and restore-payload preparation

Status: implementation contract; no mutating API calls.

## Transport acceptance

G5.35 was operator-tested successfully on Docker Engine 29.7.2 / API 1.55. The named-pipe transport is accepted for bounded GET requests. It has a connection timeout but no synchronous response-read timeout; transaction calls must therefore use conservative bounded endpoints and the runner must be designed to fail closed if the pipe stops responding.

## Next implementation unit

The next script is not another diagnostic epoch. It is the Plan stage of the transaction runner. It must:

1. Decrypt the existing DPAPI inspect bundle in memory.
2. Read live inspect for exactly the expected App, Sidecar and PostgreSQL IDs using GET /containers/{id}/json.
3. Compare immutable identities and restore-critical fields with the approved snapshot.
4. Construct App and Sidecar create request objects in memory from explicit Docker Engine API allowlists.
5. Produce only a redacted plan: resource names, operation order, selected non-secret settings, and SHA256 fingerprints. Never print or write environment values, credentials, labels, or the decrypted bundle.
6. Make zero POST/DELETE calls in Plan mode.

## Important implementation constraints

- Preserve Config.Entrypoint and Config.Cmd as JSON arrays exactly. Never flatten the Entrypoint into a CLI string.
- Do not replay Docker-generated Hostname or HostConfig.ConsoleSize when Tty=false.
- Recreate App with the same immutable image ID, all 24 environment entries, ExposedPorts, WorkingDir, volume mount, port binding, log configuration, restart policy, private IPC/Cgroup namespaces, 64 MiB shm size, and default runc runtime.
- Add the approved seccomp profile only after proving how Docker Desktop's Linux daemon can access the profile bytes. A Windows %TEMP% path must not be assumed to exist inside the daemon VM. If profile delivery is unresolved, Plan must report SECCOMP_PROFILE_DELIVERY=BLOCKED and Execute must remain unavailable.
- Recreate Sidecar from the verified source bytes and preserve its environment/config, User=node, CapDrop=ALL, SecurityOpt=no-new-privileges, and NetworkMode=container:<new-app-id>.
- Never stop, remove, recreate, or reconfigure PostgreSQL, the Docker network, or either persistent volume.
- Keep old App and Sidecar containers intact under rollback names until a real Codex task has passed.

## Execution gate

Do not enable Execute until:
- Plan mode has been reviewed against live inspect.
- Docker Engine create payloads are validated against API 1.55 schema.
- The seccomp profile delivery path to the Linux daemon is demonstrated without weakening the profile.
- Rollback has been reviewed for each failure boundary.
- The health endpoint and Sidecar functional checks are specified and bounded.

The first deliverable is the redacted Plan stage. It must not mutate Docker.