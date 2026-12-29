import { defineProviderMeta } from "../provider-meta.ts";

export default defineProviderMeta("chronovm", {
	displayName: "ChronoVM",
	vendor: "ChronoVM",
	website: "https://chronovm.com",
	sdkPackage: "ChronoVM Edge API",
	// The create's `oci_image` boots the shared toolchain image directly; nothing to bake.
	artifact: { kind: "image" },
	inputs: ["CHRONOVM_API_KEY"],
	isolation: {
		class: "microVM",
		technology: "Linux KVM microVM",
		notes:
			"Managed KVM microVMs with Docker-in-KVM; the `smp-4vcpu` template lands on the 4 vCPU / 8 GiB / 40 GB target with settable vcpus/mem_mib.",
	},
	pricing: {
		model: "published",
		components: [
			{
				id: "compute",
				resource: "cpu_memory",
				billingBasis: "provisioned",
				vendorUnit: "sandbox-hour (4 vCPU / 8 GiB)",
				usdPerUnitHour: 0.015,
				quantityRule: { kind: "linear", dimension: "vcpus", unitsPerTargetUnit: 0.25 },
				notes:
					"Flat published rate for the 4 vCPU / 8 GiB shape while provisioned; an idle sandbox sleeps at $0/hr (compute pauses, allocation persists).",
			},
		],
		targetHourlyCost: { kind: "exact", componentIds: ["compute"] },
		notes:
			"Published flat rate of $0.015/hr for the 4 vCPU / 8 GiB sandbox shape; sleeping sandboxes bill $0/hr, so the published rate is the provisioned ceiling.",
		sources: [
			{
				label: "ChronoVM pricing",
				url: "https://chronovm.com/pricing",
				checkedAt: "2026-12-29",
			},
		],
	},
	maturity: {
		status: "beta",
		notes:
			"Native REST driver booting the shared toolchain image; opt-in until a committed validation run exists.",
	},
	specPinning: "settable",
	transport: { streaming: false, syncCapMs: 60_000, detachedPoll: true },
});
