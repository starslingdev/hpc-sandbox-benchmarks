import { defineProviderMeta } from "../provider-meta.ts";

export default defineProviderMeta("kosa8", {
	displayName: "kosa8",
	vendor: "kosa8",
	website: "https://kosa8.com",
	sdkPackage: "kosa8 Cloud API",
	// The create's `image` boots the shared toolchain image directly; nothing to bake.
	artifact: { kind: "image" },
	inputs: ["KOSA8_API_KEY"],
	runtimeIdentity: "root",
	isolation: {
		class: "microVM",
		technology: "Cloud Hypervisor microVM",
		notes:
			"Each sandbox is a KVM microVM with its own guest kernel, created at the 4x8 size with a 40 GB data disk. Commands run in an OCI container inside that guest, so the in-guest probe also sees a container layer.",
	},
	pricing: {
		model: "published",
		components: [
			{
				id: "cpu",
				resource: "cpu",
				billingBasis: "active",
				vendorUnit: "vCPU-hour used",
				usdPerUnitHour: 0.048,
				quantityRule: { kind: "linear", dimension: "vcpus", unitsPerTargetUnit: 1 },
				notes:
					"Billed per second on the CPU the sandbox's VM actually uses, measured on the host, never more than its booked vCPUs.",
			},
			{
				id: "memory",
				resource: "memory",
				billingBasis: "provisioned",
				vendorUnit: "GiB",
				usdPerUnitHour: 0.0154,
				quantityRule: { kind: "linear", dimension: "memoryGb", unitsPerTargetUnit: 1 },
			},
		],
		targetHourlyCost: {
			kind: "usage_dependent",
			reason:
				"CPU is billed on vCPU-seconds used, so a 4x8 sandbox costs between $0.1232/hour (RAM only) and $0.3152/hour (every vCPU busy).",
		},
		notes:
			"Usage above a plan's included sandbox-hours is billed per second while running; no separate disk charge is listed. A sleeping sandbox pays only for its snapshot.",
		sources: [
			{
				label: "kosa8 pricing",
				url: "https://kosa8.com/pricing.md",
				checkedAt: "2026-12-02",
			},
		],
		adjustments: [
			{
				kind: "fee",
				plan: "Pro",
				resource: "plan",
				quantity: 89,
				unit: "USD/month",
				scope: "monthly",
				notes:
					"The smallest plan whose largest sandbox is 4 vCPU / 8 GB (Solo stops at 2 vCPU / 4 GB); Pro runs at most 10 sandboxes at once.",
			},
			{
				kind: "allowance",
				plan: "Pro",
				resource: "plan",
				quantity: 500,
				unit: "sandbox-hours/month",
				scope: "monthly",
				notes:
					"A sandbox-hour is one hour of a 2 vCPU / 4 GB sandbox; a 4x8 sandbox counts up to 2 an hour.",
			},
		],
	},
	maturity: {
		status: "beta",
		notes:
			"Driver over the documented kosa8 Cloud REST API: sized create from the shared toolchain image with open egress and no idle sleep, buffered exec, native background exec for long steps, and delete. Opt-in until a committed validation run exists.",
	},
	specPinning: "settable",
	transport: { streaming: false, syncCapMs: 60_000, detachedPoll: true },
});
