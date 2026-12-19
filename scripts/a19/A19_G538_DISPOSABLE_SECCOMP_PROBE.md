# A19 G5.38 — disposable seccomp proof

## Purpose

Prove that the reconstructed G5.21 profile is accepted through Docker Engine API 1.55 as inline `seccomp=<compact-json>`, is stored exactly in container inspect, and is active in a started process (`/proc/self/status` reports `Seccomp: 2`). This is not the Paperclip App recreation.

## Isolation

- Uses only the already-present pinned Paperclip image ID.
- Creates exactly one uniquely named disposable probe container.
- `NetworkMode=none`; no published ports; no mounts; no environment variables or credentials.
- Runs as `node`, drops ALL capabilities, uses a read-only root filesystem, 256 MiB memory limit and 64 PID limit. This probe isolates seccomp only; `no-new-privileges` is a separate Sidecar restriction and is not part of this test.
- Overrides image entrypoint to `node`; runs a short inline Node.js check and exits.
- Confirms App, Sidecar and PostgreSQL pinned IDs are running immediately before and after the probe.
- Deletes only the newly created container ID after verifying its ownership label and image ID.
- Never stops, renames, recreates, or changes App, Sidecar, PostgreSQL, network, or persistent volumes.

## Modes

- Default: Plan-only. No Docker mutation. Prints hashes and scope.
- Execution requires both `-Execute` and `-ApprovalToken A19-G538-DISPOSABLE-ONLY`.
- The script refuses to run if its fixed probe name already exists.
- If execution fails after creation, `finally` inspects ownership and attempts to remove only that probe. Cleanup failures report the probe ID and leave unrelated resources untouched.

## Acceptance

Require all of the following:

1. Docker API 1.55.
2. App, Sidecar and PostgreSQL exact pinned IDs are running before and after.
3. Create and start succeed.
4. Inspect reports the exact SecurityOpt array fingerprint, image ID, network `none`, and zero mounts.
5. Probe exits zero. Its code exits zero only when `/proc/self/status` contains `Seccomp: 2`.
6. Probe cleanup is confirmed.

Any failed condition is a failure; do not proceed to the App transaction. The Docker Engine helper currently enforces connect timeout but not response-read timeout, so all requests are restricted to known bounded endpoints and the script has a bounded process poll. If the named pipe stalls, operator intervention may be required.

## Operator sequence

First run Plan mode and inspect the output. Only after reviewing the plan and explicitly deciding to run the disposable probe, use the execution switch and approval token. Do not run the real App transaction from this script.

## Cleanup recovery hardening

If Docker creates the named probe but the create response is lost or cannot be parsed before the container ID is captured, the script now recovers by the fixed unique name, verifies the ownership label, pinned image ID and full container ID, then removes only that container. If ownership cannot be proven, it leaves the resource untouched and reports that manual inspection is required. Commit: `6864e42`.


## Final operator result

`PASS_A19_G538_SECCOMP_PROBE` reported. Create/start succeeded; Inspect verified the pinned image, exact seccomp SecurityOpt, no network and no mounts. The Node process exited zero only if `/proc/self/status` contained `Seccomp: 2`. The disposable container was cleaned up, and the original App, Sidecar and PostgreSQL identities/running states were rechecked unchanged. This proves Docker Engine inline seccomp delivery and runtime activation in the disposable container. It does not replace the required end-to-end Paperclip Codex task acceptance.
