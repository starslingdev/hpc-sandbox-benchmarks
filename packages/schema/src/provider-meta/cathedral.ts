import { defineProviderMeta } from "../provider-meta.ts";

export default defineProviderMeta("cathedral", {
	displayName: "Cathedral",
	vendor: "Cathedral",
	website: "https://cathedral.computer",
	// Native REST adapter over the documented v1 Sandboxes API (see packages/cathedral/README.md).
	sdkPackage: "Cathedral Sandboxes API",
	// Boots the shared public toolchain image directly from ghcr.io (`image`); nothing baked.
	artifact: { kind: "image" },
	inputs: [
		"CATHEDRAL_API_KEY",
		{ name: "CATHEDRAL_API_BASE", source: { kind: "variable" }, required: false },
	],
	isolation: {
		class: "userspace",
		technology: "gVisor sandbox on AMD SEV-SNP confidential VM",
		notes:
			"Each sealed-pool sandbox boots an OCI image inside a gVisor userspace kernel (4.19.0-gvisor observed) hosted on a hardware-encrypted AMD SEV-SNP confidential host (required_hardware: amd_sev_snp). The guest sees its exact sealed-4x8 allocation: 4 vCPU, 8 GiB RAM, and 50 GiB disk.",
	},
	pricing: {
		model: "published",
		components: [
			{
				id: "sealed-4x8",
				resource: "cpu_memory",
				billingBasis: "provisioned",
				vendorUnit: "4 vCPU / 8 GiB sealed sandbox",
				usdPerUnitHour: 0.02,
				// Sealed shapes scale linearly at $0.005 per vCPU-hour (1/2, 2/4, 4/8, 6/12, 8/16, 12/24
				// vCPU/GiB) with 50 GiB disk included; sealed-4x8 matches the 4 vCPU / 8 GiB target.
				quantityRule: { kind: "linear", dimension: "vcpus", unitsPerTargetUnit: 0.25 },
				notes: "Sealed-pool 4 vCPU / 8 GiB / 50 GiB AMD SEV-SNP sandbox at $0.02/hr.",
			},
		],
		targetHourlyCost: { kind: "exact", componentIds: ["sealed-4x8"] },
		notes:
			"Per-second billing while the sandbox is running ($0.02/hr for sealed-4x8: 4 vCPU, 8 GiB RAM, 50 GiB disk included). Disk above 50 GiB is metered separately and unused at the 40 GB target.",
		sources: [
			{
				label: "Cathedral pricing",
				url: "https://cathedral.computer/pricing",
				checkedAt: "2026-12-25",
			},
		],
	},
	maturity: {
		status: "beta",
		notes:
			"Native REST driver targeting Cathedral's v1 Sandboxes API on AMD SEV-SNP sealed-pool microVMs (sealed-4x8); opt-in until a committed validation run exists.",
	},
	// Fixed 1:2 vCPU / GiB sealed-pool shapes (1/2, 2/4, 4/8, 6/12, 8/16, 12/24), 50 GiB disk included.
	specPinning: "fixed",
	transport: {
		streaming: false,
		// Sync exec is capped at 45s by the API; longer steps detach and poll over short execs.
		syncCapMs: 30_000,
		detachedPoll: true,
	},
});
