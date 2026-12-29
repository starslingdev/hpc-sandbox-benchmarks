# ChronoVM driver

This package connects Starsling's sandbox benchmark to
[ChronoVM](https://chronovm.com): each sandbox is one hardware-isolated Linux KVM microVM running
the shared public toolchain image (`ghcr.io/starslingdev/sandbox-benchmarks-toolchain:<version>`)
straight from the registry via `oci_image`. Nothing is baked or pre-built.

It talks to the documented `/edge/v1` REST API directly. ChronoVM publishes no TypeScript client
library, so the adapter targets `fetch` (DigitalOcean precedent). Responses are parsed with arktype.

ChronoVM is **opt-in** (`bench-smoke` or the CLI can select `chronovm` alone for a targeted run);
promotion into the default benchmark matrix is a separate decision after live validation.

## Configuration

- `CHRONOVM_API_KEY` (secret): a ChronoVM API key (create at https://chronovm.com).

## Behaviour

- **Template:** the `smp-4vcpu` template (4 vCPU / 8 GiB / 40 GiB sparse root) accepts requested
  `vcpus`/`mem_mib`, so the target's 4 vCPU / 8 GiB is settable directly. The create blocks until
  the microVM reports `running`; a cold OCI pull of the multi-GB toolchain image needs the 15-minute
  bound.
- **Exec:** the runtime's per-command ceiling is 600 s (`timeout_secs`); the module declares a
  conservative 60 s synchronous cap (`syncCapMs`). Steps budgeted at 60 s or more are detached via
  `nohup sh -c '…' &` and polled over short execs (`durable: "native-launch"`).
- **Files:** the native streaming file API (`PUT/GET/DELETE /edge/v1/sandboxes/:id/files?path=…`)
  is trustworthy and declared, so the conformance suite scores an honest filesystem instead of the
  exec fallback.
- **Teardown:** `POST /edge/v1/sandboxes/:id/stop` is ChronoVM's removal; the kit reads on until
  `get` answers absent (the listing no longer carries the row).
- **Ownership:** each microVM is named by its `sandbox-benchmarks-<uuid>` marker, which the listing
  echoes back, so recovery and inventory scan by name.
- **Isolation:** hardware-isolated Linux KVM microVMs with Docker-in-KVM; the guest runs as root
  (the toolchain image's default user).

## Pricing

Published flat rate of $0.015/hr for the 4 vCPU / 8 GiB sandbox shape while provisioned. A sleeping
sandbox (idle, $0/hr compute) is `stopped`, never `ready`, so the published rate is the provisioned
ceiling. See https://chronovm.com/pricing.

Run `bun test packages/chronovm`; `bun apps/cli/src/bin/driver-check.ts --provider chronovm` is live.