# kosa8 driver

Opt-in driver for [kosa8](https://kosa8.com) Cloud sandboxes. Each sandbox is a KVM microVM with
its own guest kernel, created at a fixed size straight from the shared public toolchain image
(`ghcr.io/starslingdev/sandbox-benchmarks-toolchain:<version>`). Nothing is baked or pre-built.

It talks to the documented kosa8 Cloud REST API (`https://api.kosa8.com/v1/sandboxes`,
[docs](https://docs.kosa8.com)) directly. Responses are parsed with arktype.

## Configuration

- `KOSA8_API_KEY` (secret): an API key for an account on a plan whose largest sandbox is at least
  4 vCPU / 8 GB (Pro or above). The benchmark opens egress per sandbox, which the free Starter tier
  does not allow.

## Behaviour

- **Size:** kosa8 offers fixed sizes (`2x4`, `4x8`, `8x16`, `16x32`, vCPU x GiB). The target maps to
  `4x8` exactly, and the 40 GB data disk to `disk_gb: 40`. `prepare` checks the size and disk the
  control plane reports; the kit's `df` proves the disk in the guest.
- **Create:** a sized create answers `202 creating` and boots cold. The first create on a host also
  pulls the toolchain image (about 75 s observed for v10); readiness is polled by GET.
- **Lifecycle:** idle sleep is off (`sleep_after_s: 0`), because background steps generate no API
  traffic, and `ttl_s` is the kit's leak expiry, so an allocation every teardown missed still goes
  away. The sandbox is named by its ownership marker and labelled `purpose=sandbox-benchmarks`.
- **Egress:** kosa8's default egress is an allow-list of package registries and GitHub. Each
  benchmark sandbox is created with `egress: {internet: true}`.
- **Exec:** a buffered exec is held to 90 s, so steps of a minute or more run as native background
  commands (`background: true`) and the harness polls its done-file. Buffered output keeps the first
  and last 1 MiB of each stream; a cut result fails rather than return partial output.
- **Files:** read and written as raw bytes through `GET`/`PUT …/files?path=`.
- **Refusals:** `503 no_capacity` and `429 quota_exceeded` are retryable refusals (nothing was
  allocated); other 4xx answers are the request's own fault.
- **Isolation:** commands run in an OCI container inside the guest, so the in-guest probe also sees a
  container layer above the microVM.

Run `bun test packages/kosa8`; `bun apps/cli/src/bin/driver-check.ts --provider kosa8` is live.
