# Cathedral driver

This package connects Starsling's sandbox benchmark to [Cathedral](https://cathedral.computer):
each sandbox boots the shared public toolchain image
(`ghcr.io/starslingdev/sandbox-benchmarks-toolchain:<version>`) inside a gVisor sandbox running on
a hardware-encrypted AMD SEV-SNP confidential host (`required_hardware: "amd_sev_snp"`). Nothing
is baked or pre-built.

It talks directly to Cathedral's documented `/v1/sandboxes` REST API
(`https://cathedral.computer/openapi.json`) with zero external SDK dependencies. Creates pass
`Prefer: respond-async` (RFC 7240) so cold multi-GB toolchain pulls return HTTP 202 immediately
and settle through the driver kit's readiness polling loop. Responses are parsed with arktype.

## Configuration

- `CATHEDRAL_API_KEY` (secret): a Cathedral API key with sandbox control permissions.
- `CATHEDRAL_API_BASE` (optional variable): override the API base URL (defaults to
  `https://cathedral.computer`).

## Behaviour

- **Size:** Cathedral's sealed pool offers fixed 1:2 vCPU / GiB shapes (`sealed-1x2`,
  `sealed-2x4`, `sealed-4x8`, `sealed-6x12`, `sealed-8x16`, `sealed-12x24`), each with 50 GiB of
  included disk. The benchmark's 4 vCPU / 8 GiB / 40 GB target maps 1:1 to `sealed-4x8`
  (`$0.02/hr`, `amd_sev_snp`). `prepare` verifies the reported CPU, memory, and `amd_sev_snp`
  hardware, and the driver kit proves disk capacity after boot.
- **Exec:** Synchronous exec (`POST /v1/sandboxes/{id}/exec`) is capped at 45 s by the API, so
  steps budgeted over 30 s detach (`shell-detach`) and poll over short execs. Truncated output is
  rejected rather than returned as partial success.
- **Files:** Cathedral's `/files` endpoint is scoped to `/work`, so the driver omits `data.files`
  and relies on the kit's exec-backed fallback for arbitrary guest paths.
- **Teardown:** `DELETE /v1/sandboxes/{id}` sends a deterministic `Idempotency-Key` and returns
  HTTP 202; removal is confirmed once `GET /v1/sandboxes/{id}` reports `state: "deleted"` (or 404).
- **Cost evidence:** After confirmed teardown, the driver queries
  `GET /v1/sandboxes/{id}/usage` until `estimated: false` settles, recording provider-reported
  USD spend and running seconds.
- **Ownership:** Every sandbox is labelled `sandbox-benchmarks-marker=benchmark-<uuid>` and
  `suite=sandbox-benchmarks`, and recovery queries `GET /v1/sandboxes?label=...` directly.
