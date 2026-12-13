import { defineProviderMeta } from "../provider-meta.ts";

export default defineProviderMeta("bead", {
	displayName: "bead",
	vendor: "bead",
	website: "https://bead.run",
	sdkPackage: "e2b",
	artifact: { kind: "none" },
	inputs: [
		"BEAD_API_KEY",
		{
			name: "E2B_SANDBOX_URL",
			source: { kind: "variable" },
			required: false,
			description: "Must be unset; bead routes through its own sandbox endpoint.",
		},
	],
	isolation: {
		class: "microVM",
		technology: "Linux microVM",
		notes: "Requests 4 vCPUs, 8 GiB memory and a nominal 40 GiB disk.",
	},
	pricing: {
		model: "published",
		components: [
			{
				id: "cpu",
				resource: "cpu",
				billingBasis: "active",
				vendorUnit: "busy vCPU",
				usdPerUnitHour: 0.0045,
				quantityRule: { kind: "linear", dimension: "vcpus", unitsPerTargetUnit: 1 },
			},
			{
				id: "memory",
				resource: "memory",
				billingBasis: "provisioned",
				vendorUnit: "GiB",
				usdPerUnitHour: 0.0035,
				quantityRule: { kind: "linear", dimension: "memoryGb", unitsPerTargetUnit: 1 },
			},
		],
		targetHourlyCost: { kind: "usage_dependent", reason: "CPU charges depend on busy vCPU time." },
		notes:
			"Running sandboxes bill for configured memory and busy CPU. Retained storage has a separate rate.",
		sources: [
			{ label: "bead pricing", url: "https://bead.run/pricing.json", checkedAt: "2026-12-13" },
		],
	},
	maturity: { status: "beta", notes: "Opt-in pending a maintainer benchmark run." },
	specPinning: "fixed",
	transport: { streaming: false, syncCapMs: 60_000, detachedPoll: true },
});
