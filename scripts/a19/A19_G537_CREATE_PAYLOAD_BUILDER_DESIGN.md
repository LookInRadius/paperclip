# A19 G5.37 — create-payload builder design

Status: implementation contract for a read-only payload builder. No Docker mutations.

## Objective

Turn the operator-approved G5.27 inspect snapshot plus G5.36 live inspect into exact Docker Engine API create request bodies in memory. This stage does not create containers, stop containers, rename resources, copy files, or change networks/volumes.

## App payload

- Config must be constructed from a reviewed allowlist of Docker create API fields, not by replaying the entire inspect object.
- Preserve the exact image ID, all 24 Env entries (never display them), Entrypoint and Cmd arrays, WorkingDir, ExposedPorts, User, Tty/OpenStdin flags and other non-default create-compatible Config fields present in the approved snapshot.
- Omit Docker-generated Hostname and inactive ConsoleSize (`Tty=false`). Do not flatten Entrypoint/Cmd.
- HostConfig allowlist: Binds, LogConfig, NetworkMode, PortBindings, RestartPolicy, CgroupnsMode, IpcMode, ShmSize, Runtime, and only other explicitly reviewed non-default fields. Preserve exact values.
- Replace HostConfig.SecurityOpt with the single inline `seccomp=<profile-json>` option. Never put the profile path in the payload.
- NetworkingConfig/EndpointsConfig must attach only to the existing `paperclip-a19-test-net`; do not create or mutate the network.
- Create name must be a new unique replacement name, leaving old App intact for rollback.

## Sidecar payload

- Recreate only after the new App exists and its new container ID is known.
- Preserve its exact image ID, Config fields, Env (in memory only), `User=node`, Entrypoint/Cmd, and original source SHA256.
- HostConfig must preserve `CapDrop=[ALL]`, `SecurityOpt=[no-new-privileges]`, non-privileged mode, and `NetworkMode=container:<new-app-id>`.
- Do not create the Sidecar in this Plan stage; its container-network target does not exist yet.

## Output and validation

- Validate required fields, types, exact Entrypoint/Cmd arrays, environment counts, image IDs, mount/port/network values, security options, and JSON serializability.
- Print only resource names, field-presence results, counts, byte lengths and SHA256 fingerprints. Never print payload JSON, Env entries, profile JSON, labels, or secrets.
- Hash canonical UTF-8 compact JSON for Config, HostConfig, NetworkingConfig and full create body.
- Explicitly report `DOCKER_MUTATIONS=NONE` and `CREATE_REQUESTS_SENT=0`.
- Fail closed on any unknown non-default Config or HostConfig field; list field names only and require review rather than silently dropping them. Config `Hostname` is treated as Docker-generated only when it exactly equals the old container's 12-character ID prefix; it is then omitted so Docker generates a new hostname. Any other non-default Hostname blocks the plan. Explicitly classify `MaskedPaths` and `ReadonlyPaths` as daemon/runtime inspect metadata (not create request fields): require both snapshot and live values to be arrays of strings and exactly equal, report only their counts, then omit them from create payload. Omit `ConsoleSize` only when `Tty=false`; otherwise fail closed.

## Gate after G5.37

Only after operator review of payload fingerprints and field-presence report may a separate disposable create-only seccomp test be considered. It must use no persistent mounts, no published ports, no secrets, and must be removed after inspect proves the exact seccomp profile is active. The real App transaction remains a separate explicitly approved operation with rollback.

PostgreSQL, the existing network, and both persistent volumes are immutable throughout all A19 App/Sidecar work.