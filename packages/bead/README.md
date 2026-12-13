# bead

[bead](https://bead.run) runs Linux sandboxes through its [E2B-compatible API](https://docs.bead.run/e2b-compatibility).
The driver requests the stock base image at 4 vCPUs, 8 GiB and 40 GiB nominal disk.
The harness installs its tools using the existing stock-image setup path. It measures
filesystem capacity after boot and allows for filesystem metadata.

Set `BEAD_API_KEY` in the benchmark's privileged environment with access to a dedicated
bead organization. Dispatch **Provider smoke test** with provider `bead` and one
replica. The published compute rates distinguish configured memory from busy CPU time.
