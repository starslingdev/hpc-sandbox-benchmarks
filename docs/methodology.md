# Methodology

How a number in this repo's dataset is produced, and the caveats that keep it comparable across
providers and over time.

## North star

Compare sandbox **providers**, not bare-metal hardware. Every provider is asked to run the same
workloads on the same pinned spec, and the results are normalized into one schema-validated dataset.

Where a vendor exposes more than one **isolation technology**, each is a first-class provider variant
so the comparison attributes results to the isolation the sandbox actually used: the `daytona-vm-*`
variants (a `SandboxClass.LINUX_VM` microVM, below) vs `daytona-container` (a Sysbox/OCI container), and
`modal-gvisor` (Modal's default gVisor runtime) vs `modal-vm-fixed` and `modal-vm-burst` (Modal's gVisor-free VM runtime, with the CPU pinned or allowed to burst). Each provider's
declared isolation is the authoritative label and is shown in the leaderboard's **Providers in this
run** roster. Every suite's setup probe records the detected runtime, boundary class, confidence,
machine VMM, and container runtime. The system suite repeats the same probe with network evidence
and records the individual signals and ranked candidates. The shared classifier scores firmware,
SMBIOS, devices, kernel, mount, cgroup, and container signals separately for
the machine and container layers, then reports the innermost visible boundary with its evidence
confidence: `confirmed` for a self-identifying runtime, `strong` for a distinctive signature, and
`likely` for shared structural signals. The roster prefers the later system record when available
and falls back to the setup result. Older runs may retain coarse `detectedIsolation` values
(`gvisor`, `container`, `vm`, or `unknown`).
`observedSpecs.virtualization` comes from `systemd-detect-virt` and describes a visible
virtualization layer, not necessarily the sandbox boundary: a container and a microVM can
both report `kvm`. Neither probe proves tenancy, host placement, or a vendor's internal implementation.
No in-guest detector can identify every possible implementation: a provider can hide firmware and
hypervisor identifiers, and several runtimes expose the same guest devices. The classifier reports
`vm-unidentified` or `unknown` rather than assigning a specific runtime from generic KVM/virtio
evidence or the absence of a CPUID flag. Weak single hints remain in the ranked evidence but do not
become a named machine verdict. Detection remains a cross-check on the declaration; a
contradiction requires review of the underlying signals rather than an automatic relabeling.
The committed Run 35819944942 predates this stricter rule. Its Vercel system records
label `oci-container` from a weak marker plus just one hardening signal; those historical labels
should be treated as unconfirmed until that provider is remeasured. The new rule requires two
independent live containment signals before reporting a generic OCI container.

### Daytona v2 variants

Daytona's v2 control plane makes every Linux sandbox a microVM, and the org's catalog exposes only Zen 5
(amd64, `us-east-ash-1`) and arm64 (`us-east-iad-1`; a CPU-type pin there never starts, so none is set).
Four first-class variants cross those two architectures with two resource shapes, mirroring how Modal
separates a fixed request from a bursting one:

| Variant | Arch / region | CPU type | Guaranteed | Ceiling |
|---|---|---|---|---|
| `daytona-vm-zen5` (Daytona (VM)) | amd64, `us-east-ash-1` | `zen5` | 2 cores (4 vCPU), 8 GiB, 40 GiB | same: cannot burst |
| `daytona-vm-zen5-burst` (Daytona (VM, burst)) | amd64, `us-east-ash-1` | `zen5` | 1 core (2 vCPU), 8 GiB, 40 GiB | CPU up to 4 cores (8 vCPU), memory up to 16 GiB (the shared burst ceiling) |
| `daytona-vm-arm` (Daytona (VM, arm)) | arm64, `us-east-iad-1` | none | 2 cores (4 vCPU), 8 GiB, 40 GiB | same: cannot burst |
| `daytona-vm-arm-burst` (Daytona (VM, arm, burst)) | arm64, `us-east-iad-1` | none | 1 core (2 vCPU), 8 GiB, 40 GiB | CPU up to 4 cores (8 vCPU), memory up to 16 GiB (the shared burst ceiling) |

A fixed variant must hold `TARGET_SPEC` exactly, so `specMatched` is true by construction. A burst
variant reserves memory at the spec (Daytona hotplugs memory too slowly to burst it, as Modal's VM
runtime also reserves it) but guarantees only the smallest CPU Daytona grants beside 8 GiB, so its guest
sees the burst ceiling rather than 4 vCPU. Like Modal, it is therefore compared on its own terms, not
as a spec match. The pre-split `daytona-vm` id is retired: committed runs that carry it keep parsing and resolve to `daytona-vm-zen5-burst`, so they render as "Daytona (VM, burst)" (the unqualified "Daytona (VM)" now names the fixed Zen 5 variant) and take its economics. The arm variants
boot the arm64 half of the toolchain image, which is a two-platform (amd64 + arm64) image index from
v10 on; each half is built natively from the same pins and profiles. They stay best-effort until they
have a clean published run.

### Shared burst bounds

Every burst variant (`daytona-vm-zen5-burst`, `daytona-vm-arm-burst`, `modal-vm-burst`) is created with the same floor and ceiling, `BURST_BOUNDS` in `packages/schema/src/target-spec.ts`: 2 vCPU to 8 vCPU and 8 GiB to 16 GiB. Daytona's smallest CPU guarantee is 1 core (2 vCPU) and it takes the ceiling as `cpuMax` (cores) and `memoryMax`; Modal takes `cpu`/`cpuLimit` (vCPU on the VM runtime, 1 vCPU = 1 core, so Modal's 2 to 8 is Daytona's 1 to 4 cores) and `memoryMiB`/`memoryLimitMiB`. Probed 2026-11-23: both guests report 8 processors, and under memory pressure MemTotal grows from the floor to about 16 GiB on both (neither VM exposes a cgroup `cpu.max`/`memory.max`, so the guest's processor count and MemTotal are the observable limits).

### Modal VM variants

Modal's `runtime: "vm"` sandbox is a cloud-hypervisor microVM. Two first-class variants differ only in the CPU request:

| Variant | CPU | Memory |
|---|---|---|
| `modal-vm-fixed` (Modal (VM)) | `cpu` = `cpuLimit` = 4 (the guest sees 4 vCPU): cannot burst | 8 GiB reserved and limited |
| `modal-vm-burst` (Modal (VM, burst)) | `cpu` 2, `cpuLimit` 8 (the shared burst bounds) | request 8 GiB, limit 16 GiB |

#### CPU units and billing on the VM runtime

Modal's docs describe `cpu` as physical cores (1 core = 2 vCPU), but on the VM (v2) runtime **Modal confirmed on 2026-11-23 that 1 vCPU = 1 core**: `cpu=N` is N vCPU and N billed cores, priced at the core rate ($0.00003942 per core-second, $0.141912 per core-hour). Our probe evidence agrees:

- A `runtime: "vm"` sandbox with `cpu` = `cpuLimit` = N shows N guest processors (`env -u OMP_NUM_THREADS -u OMP_THREAD_LIMIT nproc`, `grep -c ^processor /proc/cpuinfo`, `lscpu` `CPU(s)`) for N = 2, 4 and 8, with `Thread(s) per core: 1`, `Hypervisor vendor: KVM` and no cgroup `cpu.max`.
- `SandboxGetTimeRangeStats` billed 2.00, 4.00 and 8.01 core units for those sandboxes over about 145 s idle (billed CPU USD ÷ (lifetime × $0.00003942)), the same with and without `experimentalOptions.performance_sensitive`.
- The performance-sensitive pool (what both `modal-vm-*` variants request) landed on AMD EPYC 9655P in every probe; the non-performance pool varied (EPYC 9654, Xeon 6975P-C, Xeon Platinum 8375C), so it is not a stable benchmarking pool.

So the catalog prices a target vCPU at one `cpu` unit on every Modal variant, from one shared rate card (`modalPricing`: 4 vCPU + 8 GiB = $0.5676 + $0.1921 = $0.7597/hour reserved; it was $0.4759 for `modal-gvisor` under the earlier 0.5 rule). Catalog rates are still metadata only (Modal is usage-dependent, so no economics row is derived from them).

**gVisor rests on billing evidence, not a Modal confirmation.** Modal's confirmation covers the VM runtime only. Probed 2026-11-23 on `runtime: "gvisor"` (1 GiB, about 165 s lifetime, perf and non-perf alike): `cpu` = `cpuLimit` = 2, 4 and 8 billed 2.00, 4.00 and 8.00 core units and the guest showed 2, 4 and 8 processors (`Thread(s) per core: 1`, `detect-virt=container-other`, no cgroup `cpu.max`). The guest shows a minimum of 2 processors, so `cpu` 0.125 and 1 both showed 2 but billed 0.125 and 1.00 units. The shipped shape (`cpu` 0.125, no limit) is billed by usage (about 0.136 units idle) while the guest saw up to 17 processors, so its real cost is the billed amount, not a reserved rate.

**Burst cost.** Modal bills `max(request, usage)` per second: a `modal-vm-burst` sandbox (`cpu` 2, `cpuLimit` 8, request 8 GiB, limit 16 GiB) pays at least 2 cores + 8 GiB ($0.2838 + $0.1921 = $0.4759/hour) and at most 8 cores + 16 GiB ($1.1353 + $0.3842 = $1.5195/hour), depending on the CPU and memory it actually uses. The benchmark's reported cost is the billed amount from `SandboxGetTimeRangeStats`, not an estimate from these rates.

A fixed variant holds `TARGET_SPEC`; a burst variant is compared on its own terms. The pre-split `modal-vm` id is retired: committed runs that carry it keep parsing and resolve to `modal-vm-burst`, so they render as "Modal (VM, burst)" (the unqualified "Modal (VM)" now names the fixed variant). Both share the toolchain image with `modal-gvisor`, so neither needs its own bake.

## Target spec

Every provider is created at one pinned [`TARGET_SPEC`](../packages/schema/src/target-spec.ts): **4 vCPU,
8 GiB RAM, 40 GB disk**. 8 GiB RAM fits inside every provider's reproducible envelope (E2B caps sandbox
RAM at 8 GiB); vCPU is pinned at 4 because Blaxel couples CPU to RAM (8 GiB forces 4 vCPU there), so
targeting 4 lets every provider — Blaxel included — match on the same shape. A provider that can't express a dimension
runs with its actuals recorded and the mismatch disclosed (`specMatched`). Its measurements stay in the
rankings, but the leaderboard flags the provider with an explicit **Comparability warning** naming its
observed allocation, so its ranks are never read as like-for-like with the compute-matched providers.

Vercel exposes only a vCPU resource knob and derives memory at 2048 MB per vCPU, so requesting four
vCPU reaches the 8 GiB target as a coupled point. Its SDK does not expose a disk-size knob; available
disk is measured in the guest and disk-gated suites skip honestly when the observed mount is too small.

Daytona container-class sandboxes in this org reject disk above 10 GB (`Disk request 40GB exceeds
maximum allowed per sandbox (10GB)`, toolchain bake 43780173359). `daytona-container` is therefore
baked and prepared at 10 GiB disk — not the 40 GiB `TARGET_SPEC` that the `daytona-vm-*` variants and the other
providers use. CPU and memory stay at 4 vCPU / 8 GiB (`specMatched` still judges only that pair).
Observed disk is recorded on the Run; suites whose `minDiskGb` exceeds what the guest has free
(notably `realworld-mastra` at 30 GiB and `realworld-openclaw` at 25 GiB) skip with an Insufficient
disk coverage gap rather than running as if the 40 GiB target had been honored.

## Dimensions and metrics

Results land on a closed, ordered set of [`DIMENSIONS`](../packages/schema/src/metrics.ts): `lifecycle`,
`control-plane`, `cpu`, `disk`, `memory`, `network`, `system`, `realworld`, `economics`. Each catalogued
[`MetricDef`](../packages/schema/src/metrics.ts) declares its `dimension`, `unit`, `direction` (HIB =
higher-is-better, LIB = lower-is-better), and whether it `headline`s its dimension. A dimension has one headline metric, except network which has both WAN directions
(enforced at catalog load; see ADR-0015); the leaderboard ranks *every* emitted metric and
leads each dimension with its headline.

### Disk I/O mode

The disk suite runs fio with O_DIRECT on every provider, so each request reaches the virtual disk
and the host storage behind it. That is what a cold install, a database commit or a build larger
than memory waits on. The mode is one setting (`DISK_FIO_DIRECT`), the mode is part of every fio
metric id, and Runs are compared only within one mode. The reasoning, and what buffered mode
measures on this job instead, is in [ADR-0020](./adr/0020-disk-suite-o-direct.md).

### How the leaderboard is laid out

Which sections exist is driven by the data — a dimension no provider emitted is simply absent — but the
order and the emphasis are editorial, and they follow this document's argument:

- **`realworld` leads, and it is drawn rather than tabulated.** Synthetic scores say what the hardware
  *can* do; the real-world suites say what a developer or a CI job actually waits on, which is the
  question the benchmark exists to answer. That section opens with one stacked chart per repo — see
  [The realworld charts](#the-realworld-charts) — and folds its per-task tables behind a `<details>`.
- **The synthetic microbenchmarks collapse — but each is charted too.** `cpu`, `disk`, `memory`,
  `network` and `system` each load one hardware axis in isolation, so their tables render inside a
  collapsed `<details>`. The `##` heading stays outside it: a measured axis must never look like one
  that never ran. Above the collapse sits the dimension's headline metrics as ranked bar charts, and
  every other ranked metric's chart sits beside its table inside — see
  [The metric charts](#the-metric-charts).
- **Everything else stays expanded.** `lifecycle` and `control-plane` are harness-measured timings of
  the provider's own API — a spawn a user waits on, not a synthetic load — and `economics` is the
  provider's published price. None is a microbenchmark, so none is hidden.
- **`economics` shows cost, not price.** A cost-vs-time scatter of each environment's three-pipeline
  total leads, then one [cost per pipeline run](#cost-per-pipeline-run) chart per realworld pipeline.
  The tables and provider bills sit in one fold beneath. No hourly price is shown.

The header links each identifier to its primary source: the run id to the `bench-matrix` workflow run
that produced the measurements, the commit to the tree they were measured against, and the dataset link
to the committed Run document the tables were rendered from — so any number on the page can be traced
back to its raw Samples. (A Run spliced from two CI runs — a composite `<runA>+<runB>` id, see
[`data/dataset/index.json`](../data/dataset/index.json) — links each half separately; no single workflow
run owns the pair.) The order, the collapse, and the links are all gated
against the committed artifact by `tooling/repo-checks/src/leaderboard-artifact-sync.test.ts`.

### The realworld charts

Each chart is one repo. Each bar is one environment's whole pipeline for that repo; each segment is one
task, in the suite's real execution order, coloured on an ordinal ramp so colour order *is* execution
order. Rows sort fastest-first and the fastest is badged.

Four properties are load-bearing, and each one is a claim the picture would otherwise make silently:

- **A bar is the SUM OF THE PER-TASK MEDIANS, not the median of any pipeline that ran.** In a stacked
  bar the segments must add up to the bar — that is what stacking means — so the total is arithmetic
  over the same p50s the tables below print, and no single execution ever took exactly that long. The
  caption under every chart says so.
- **Each chart scales to its own slowest pipeline.** The slowest environment fills the track and
  every other bar is read against it, so a fast suite is never a cluster of slivers at the left of
  an empty track because a slower suite set the scale. The cost is that a second is NOT the same
  length in two charts — so compare bar lengths within a chart and the printed totals across
  charts, and the caption under every chart says so. (The charts once shared one run-wide time
  scale; Better-Auth at a quarter of Mastra's width was unreadable, and the comparison a chart
  exists to draw is between its own environments.)
- **An environment is charted only if it completed EVERY task the suite exercised.** Summing the tasks a
  provider did run and drawing it beside providers that ran them all would show a fast bar for an
  environment that skipped the work — the same "a gap is not a zero" rule the tables follow.
- **Environments that did not complete the suite are listed under the bars**, with the outcome and the
  reason the run recorded. Dropping them would turn a chart that discloses its gaps into one that
  appears to have none.

A suite is charted only when at least two environments completed it; with fewer, the section keeps its
tables in the open, because hiding numbers behind a triangle whose figures do not exist would take them
off the page entirely.

Each chart is drawn from one self-contained HTML document (inline styles, fonts inlined as `data:`
URIs, no script) built deterministically from the committed Run, then screenshotted by headless Chrome
at 2× and committed as a WebP that the Markdown embeds at logical size via `<img width>`. The split
matters for what can be checked where: the HTML is byte-deterministic everywhere, so
`leaderboard-artifact-sync` re-derives the figure list from the Run, checks the document links exactly
that set, that each committed WebP has the promised geometry, and that the chart HTML renders the same
bytes twice — all without a browser. The pixels themselves are Chrome's, and Chrome's rasterisation is
not byte-stable across machines, so they are authored in one place: the *Update leaderboard* workflow,
which provisions the browser build its lockfile pins via `scripts/pin-chrome.sh` (the same script a
maintainer can use for a pinned local render), rasterises every chart twice, and fails on a byte
mismatch. A raster cannot be reviewed as a diff —
which is exactly why the per-task tables stay one click below the charts as the auditable receipts.

### Comparing two runs

Two leaderboard renders of the same suite cannot show that everything got faster: when the
order is unchanged and the whole distribution shifted, the two pictures look alike with different
numbers on them. `bun apps/cli/src/bin/compare-figures.ts <runA.json> <runB.json> <out-dir>`
draws both runs in one chart per realworld suite: each environment is a pair of stacked bars — the
older run's faded above the newer run's, each chipped with its month — on one scale, with the
signed change in the summed medians beside the newer total. Two rules keep it honest: the bars
sum only the tasks **both** runs exercised (a task only one run ran is excluded from both bars
and named in the caption, so a longer pipeline never reads as a slowdown), and an environment
charted in only one run keeps its row with the other side disclosed. The output directory is
the caller's — `docs/figures/` is the leaderboard's and gated to exactly what it links.

### The metric charts

Every synthetic metric the board ranks for at least two environments is also drawn, in the same
style as the realworld charts, as one ranked bar chart per metric:

- **The bars are the table's numbers.** Each bar is the metric's median across sandboxes — the
  value in the table beneath it — and the whisker over it is the table's 95% cluster-bootstrap
  interval. The chart is built from the board's rows, not from a second derivation, so chart and
  table cannot disagree.
- **Best first, and every environment ranked first wears the badge.** The board shares a rank
  between environments its test could not separate; a statistical tie at the top is two badges,
  because the chart must not invent a winner the statistics did not find.
- **Each chart scales to its own maximum.** The units differ from metric to metric, so unlike the
  realworld charts there is no shared scale to keep, and the caption says so. The scale is the
  widest interval bound, capped at 15% past the largest value: one very wide interval (a bound 93×
  its median has been published) would otherwise shrink every bar to a sliver. A whisker past the
  cap is cut at the chart edge, and the legend discloses the cut.
- **Environments with no result are listed under the bars** with the outcome and reason the run
  recorded, exactly as the realworld charts disclose an incomplete pipeline. A derived metric
  (a published price) lists none: an environment without a price is not a coverage gap.

The metric charts go through the same document → Chrome → WebP pipeline as the realworld charts,
are written to the same directory, and are gated by the same artifact test: the figure list is
re-derived from the Run and the board, the document must link exactly that set, and every committed
WebP must have the promised geometry.

Metrics come from three sources:

- **PTS-derived** — generated from vendored Phoronix Test Suite profiles (see the
  [ADR-0003](./adr/0003-generated-pts-catalog-and-drift-gate.md)). The generator owns the
  XML-derived fields and id-uniqueness; a hand-authored override map supplies editorial fields.
  A `<Result>` maps onto the catalog by its versionless test + `<Description>`; profiles whose
  parsers post several scales under one description (fio: bandwidth + IOPS from a single run) get
  one metric per scale, disambiguated by a `pts.scale` pin the mapping also matches on.
- **Harness-measured** — lifecycle (spawn/exec/snapshot/teardown) and control-plane (info/list)
  timings PTS can't see, measured directly around the provider SDK calls.
- **Derived (economics)** — never measured; computed from pricing + measured runtime (below).

## Economics ($/run)

The `economics` dimension is exact-only. The cited registry in
[`providers.ts`](../packages/schema/src/providers.ts) retains each official component rate, original
vendor unit, billing basis, intrinsic quantity rule, allowances/fees, source URL, and verification
date. A component does not store a quantity for the current benchmark shape: its vendor billing-unit
quantity is derived from each Run's `TargetSpec` when pricing is applied. `usd_per_hour` is emitted
only when those components form a **complete deterministic CPU-plus-memory charge** for that Run's
requested allocation. Runtime-prorated `usd_per_lifecycle` and `usd_per_compute_run` require that same
exact hourly denominator; a null hourly total emits none of the three metrics and never reads as zero.

This distinction keeps published-but-dynamic providers visible and auditable without ranking an
assumption:

- **Modal is usage-dependent.** Modal bills `max(request, usage)`, and its sandboxes run with CPU
  bursting above the request, so the catalog rate × reservation understates what a sandbox cost.
  Catalog rates remain metadata and produce no economics rows; the billed cost of each sandbox is
  retained instead as provider-reported `costEvidence` (below).
- **Blaxel and Vercel are unranked** because CPU is active-use billed. Their cited 100%-active values
  (`$0.3312/hr` and `$0.6816/hr`) are useful references, not observed totals for I/O-heavy Runs.
- **run.cloud is unranked** because `$0.0593784/hr` is only its reserved CPU floor plus provisioned
  memory; CPU burst above that floor is separately metered and the historical Runs do not retain it.
- **Microsandbox Cloud and Namespace are unranked** because the applicable total depends on plan fees,
  included monthly pools, and prepaid/overage consumption.

Provider-observed `costEvidence` is separate from catalog-derived economics. Run v5 retains one
record per benchmark sandbox cell. `observed` means the provider hook returned a structurally valid,
sandbox-attributed public API result after confirmed teardown; schema validation does not independently
authenticate that external response. `missing` records why a usable result is unavailable and never
means zero. `providerCostTotal(records, expectedCells)` produces an exact total only relative to the
authoritative expected cells supplied by its caller: the record cells must equal that set exactly and
all records must be observed, cell-unique, sandbox-unique, and use one currency.

Modal records `observed`, `provider_reported` USD from `SandboxGetTimeRangeStats` (the RPC behind
`app.sandboxes.stats()`), filtered on the sandbox's `sandbox-benchmarks-marker` tag, so the figure is
exactly that sandbox's billed CPU and memory, burst included. The figure moves for several seconds
after terminate; the hook waits for it to settle and otherwise records `missing`, never a partial
figure. run.cloud records `provider_reported` USD from `GET /run-cloud/sandboxes/{id}/cost`: the
ledger's nanodollar totals for that one sandbox (reserved CPU, memory, and CPU burst above the
reservation), the amounts it reports to Stripe. The hook records the bill only once it is `final`;
an `accruing` bill at the capture deadline is `missing`. Its billed wall seconds are the sandbox's
created-to-destroyed lifetime.

Daytona's daytona-container cell (v0) records `provider_reported` USD from the analytics API
(allocation × wall clock, no burst). The daytona-vm-* variants (v2) record
`calculated_from_provider_usage`: each usage-history minute is priced at max(measured, guarantee) at
the dated list rates, Zen 5 cores at $0.235/core-hr and arm64 cores at the lowest tier,
$0.101/core-hr (the CPU generation an unpinned arm64 sandbox receives is unconfirmed, so that rate is
unverified). A bill not settled within the hook budget is recorded `missing`, never zero.

### Measured cost on the board

The leaderboard renders `costEvidence` in the `economics` section as **Provider bills**, derived from
the Run alone (`packages/results/src/lib/measured-cost.ts`); nothing about it is stored as a Metric.

- **What the figure is.** One observed record is one sandbox's whole bill as the provider reported it
  after teardown. For Modal that is CPU and memory, burst above the request included: a sandbox kept
  busy on more cores than it requested is billed for them, which is exactly what the catalog
  reservation price cannot show. The `Source` column says whether the provider reported the amount or
  it was calculated from provider-reported usage.
- **How it is scoped.** Every Modal benchmark sandbox carries a `sandbox-benchmarks-marker=<marker>`
  tag, and the stats query filters on that tag, so the figure covers that sandbox and nothing else on
  the shared account.
- **How it is summarised.** Per provider and suite: the median across measured sandboxes (one
  sandbox, one figure, like every other board value), the lowest and highest bill, and how many of
  the suite's sandboxes were measured. A realworld sandbox runs its pipeline once, but its bill is
  not the cost of one pipeline run: it covers the sandbox's whole billed lifetime — boot, toolchain
  setup, the runner's untimed warm-up of every lint/typecheck/test task, result collection — about
  2–4× the timed steps on run 43863642458. A total — per suite, and across the
  provider's whole Run — is `providerCostTotal` over the expected cells, so it is printed only when
  every one of them has an observed record.
- **Which sandboxes are expected.** Every cell with a cost record, plus every cell the Run attributes
  measurements to through `artifactEvidence`. A sandbox that ran and left no cost record is counted
  as `no_cost_record`, so it cannot disappear from the denominator.
- **When it is absent.** A `missing` record (unsupported API, not sandbox-scoped, a provider API error
  such as a throttled stats query, an invalid response, or unconfirmed teardown) or no record at all
  makes that sandbox **unmeasured**: it is listed by reason and never enters a median or a total as
  zero. Providers without a cost hook record nothing and do not appear in the section; their only
  cost figures are the catalog economics above it.
- **How it is drawn.** As the Billed bars of the cost-per-pipeline-run charts, each bill scaled to
  its pipeline's timed share (below). The synthetic suites stay table-only: their per-sandbox bill
  depends on how long the harness kept sampling.
- **Why it is not ranked.** Only providers with a sandbox-scoped billing API can appear, and a usage
  bill and a reservation price answer different questions. Putting Modal's bill in the `economics`
  table would rank it against catalog prices that assume an idle-or-full reservation.

Run v6 separately retains `artifactEvidence` for every benchmark sandbox cell. The host writes the
requested provider artifact before probing the sandbox. Canonical release refs are upgraded to
`guest-fingerprint` only after the running guest reports the expected toolchain manifest; the schema,
not the producer, derives that expectation from the provider/artifact mapping and release constants.
Thus matching producer-supplied claims cannot manufacture verification, a stale manifest fails before
benchmarking, and a noncanonical override remains visible as `request-fallback` rather than being
silently treated as verified. The record carries run, provider, suite, replicate, and sandbox identity
through normalization and aggregation.

Allowances remain metadata, never headline discounts: Daytona's first 5 GiB is a **per-sandbox disk
allowance**, not free memory, and monthly pools cannot establish the intrinsic cost of one sandbox
hour. Disk rates and allowances are retained where published but excluded from economics because disk
is not a benchmark comparison axis and rates are not uniformly available. Economics enriches a
provider only after it produced at least one measured metric, so it never promotes a pending row.

### Cost per pipeline run

`packages/results/src/lib/pipeline-cost.ts` prices one run of each realworld pipeline per provider:
the median across sandboxes that completed it, lowest and highest beside it, never ranked. Both
kinds of row price the same window, the pipeline's timed steps:

- **Billed** where every completed sandbox has a USD bill that records its billed seconds
  (`BILLED_WALL_SECONDS`): each bill × the sandbox's timed seconds ÷ its billed seconds. That keeps
  the provider's real billed rate — burst above the reservation included — while dropping the
  boot, setup and untimed warm-ups the bill also covers. It assumes the rate was even across the
  sandbox's life; a burst-billed sandbox idle during setup paid less there, so its pipeline share
  is if anything understated. One bill that cannot be split sends the whole row to the estimate.
- **Estimated** otherwise: every published per-sandbox on-demand component at the requested size,
  disk included (`fullHourlyPrice`, narrowed by `fullPriceComponentIds`), × the timed steps. An
  estimate is _at most_ the billed share when a component bills only while in use, _at least_ when
  one bills usage above the reservation. Plan fees are excluded.

Terms are defined in
[`packages/schema/CONTEXT.md`](../packages/schema/CONTEXT.md).

## Host vs. effective specs (the host-fingerprint caveat)

`ObservedSpecs` splits what a Run saw into two sides:

- **Effective** (`vcpus`/`memoryGb`/`diskGb`) — the sandbox's actual size (cgroup quota where enforced),
  from the in-sandbox spec probe.
- **Host** (`hostVcpus`/`hostMemoryGb`/`cpuModel`/…) — the underlying machine, parsed from the PTS
  composite's `<System>` block.

In a container `<System>` discloses the **host** (e.g. a 48-thread EPYC), not the 4-vCPU sandbox quota.
The normalizer therefore maps `<System>` only to the host side and merges it **under** the spec probe,
so a host disclosure can never masquerade as the sandbox's effective size. Forensic logs are captured as
a `*--forensics.tar.gz` tarball (a tarball, not loose files, so nested `.xml` can't be misrouted).

PTS `MONITOR`/sensor data is deliberately **not** collected: it's host-level (unattributable per
provider) and its empty-`<Identifier>` `<Result>` nodes would abort extraction — the producer unsets
`MONITOR`.

## Transport model

Providers differ in how their `@computesdk/*` adapter executes a command. Each declares a
[`ProviderTransport`](../packages/schema/src/providers.ts) capability (`streaming`, `syncCapMs`,
`detachedPoll`), and the harness selects a transport per step: a step that could reach the integration's
synchronous durability threshold runs **detached + poll** where supported, everything else runs directly.
That threshold may be a measured/vendor limit (for example Daytona's server-side HTTP 408) or a
conservative policy where one long connection is unvalidated. Vercel uses a 60-second policy threshold,
so 20–80-minute suites such as Mastra launch detached and remain observable through short polls.

## The dataset pipeline

1. **Run** — `bench-suite <provider> <suite> <runId> --replicates <indices>` boots one sandbox per
   replicate index (concurrently, from one process), runs the suite's mise tasks in each, pulls the raw
   trees (`data/raw/<runId>/r<idx>/<provider>/<suite>/`), and normalizes each into its own shard Run
   document (`data/runs/<runId>-r<idx>.json`) stamped with that replicate index. `--replicate <idx>` is
   the single-sandbox spelling, writing the un-suffixed `data/runs/<runId>.json`.
2. **Matrix** — the `bench-matrix` workflow freezes provider, suite, and replicate cells into account
   batches, then calls the reusable `bench-suite` workflow for each batch; each
   `(provider, suite)` cell drives that suite's whole replicate fleet itself and uploads all its shard
   Runs as one artifact. **Replicates are not a runner axis.** A bench runner is idle for essentially
   its whole life — it creates a sandbox and polls it — so a runner per replicate billed R idle runners
   to do one runner's work. Driving the fleet in-process leaves the sandbox count, provider load, and
   wall clock unchanged (the cell's wall clock is its slowest replicate, not their sum) while the runner
   bill stops scaling with R. Isolation is preserved: every replicate runs to completion and writes its
   shard even when a peer dies, and the cell goes red at the end if any did.

   [`packages/schema/src/suites.ts`](../packages/schema/src/suites.ts) is the source of truth for wave
   membership, wave order, replicate defaults, and fixed pass defaults. It orders **Synthetic -
   Memory** (`synthetic-memory`), **Synthetic - System** (`synthetic-system`), then `realworld`;
   verification rejects mixed or out-of-order batches and rounds. Two axes are the statistical knobs,
   both defaulting to that per-suite schema config so a bare dispatch carries the intended power
   (subject to the genuine near-tie limit noted below — no sample size resolves providers that are truly
   within a few percent):
   - **replicates** — R sandboxes per cell, the between-machine axis (`replicas` blank = each suite's
     `Suite.defaultReplicas`; a number overrides every suite).
   - **PTS passes** — the within-machine axis. Bounded publication uses fixed suite defaults:
     managed plans reject convergence because DynamicRunCount does not provide a frozen published sample
     count. Completeness proves every planned pass.

   The `bench-smoke` workflow is this same step, narrowed: the same plan action over a single
   dispatched provider and suite, calling the same reusable `bench-suite` workflow, defaulting to one
   replicate — and then stopping. It has no step 3, so a smoke run exercises the live lane end to end
   (credentials, sandbox lifecycle, the in-sandbox producer, normalization, artifacts) without moving
   the published dataset. Its one behavioural difference is that it *requires* its dispatched provider
   to reach `validated`, so a missing credential fails the run rather than being recorded as a skip.
3. **Aggregate → promote → commit** — the `commit-dataset` workflow (the matrix's `publish` job calls
   it) collects every shard, `aggregate`s them into one candidate Run (measured metrics unioned, the ≥2
   replicate sandboxes of one `(provider, suite)` folded into per-metric replicate breakdowns, economics
   re-derived from the merged set), then `promote`s it (gate: ≥1 validated provider) into the committed
   dataset at `data/dataset/` with a newest-first index, and opens a PR to land it on `main`. This step
   commits only the machine-readable dataset — it never touches `LEADERBOARD.md`.
4. **Leaderboard** — the `update-leaderboard` workflow renders a chosen committed Run into a ranked
   Markdown table per dimension (`leaderboard`) and opens a PR to update `LEADERBOARD.md`. It is a
   deliberate, maintainer-dispatched step (default: the newest committed run), so the dataset can grow a
   run per matrix run while the public comparison surface only moves when someone updates it. See
   [CI & secrets](./ci-secrets.md) rule 7.
5. **Stability gate** — `stability <prev> <cur>` flags any provider metric that shifted beyond the noise
   threshold across Runs, comparing only provenance-matched (same `appVersion` + `arguments`) metrics.

Every Run is validated against the schema at the producer boundary, so no malformed Run reaches a
consumer. The whole pipeline is reproducible: a committed `bun.lock`, vendored PTS profiles, and a
byte-stable catalog held by the drift gate.
