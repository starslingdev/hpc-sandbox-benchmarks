// The ChronoVM DriverModule: the kit's driver over the adapter, bound to the real REST transport
// here and nowhere else. Tests lower the same module over a fake router through `vendorDriver`.

import { coverage, defineVendorDriver } from "@sandbox-benchmarks/driver/vendor";
import { TARGET_SPEC } from "@sandbox-benchmarks/schema/target-spec";
import { CHRONOVM_PROVENANCE } from "./provenance.ts";
import {
	CHRONOVM_API,
	CHRONOVM_NAME,
	CHRONOVM_SANDBOX_ID,
	CONTROL_TIMEOUT_MS,
	CREATE_TIMEOUT_MS,
	chronovmVendor,
	EXEC_TIMEOUT_MS,
} from "./vendor.ts";

export { CHRONOVM_PROVENANCE };

const MIN = 60_000;
const READY_TIMEOUT_MS = 10 * MIN;
const DELETE_TIMEOUT_MS = READY_TIMEOUT_MS + 2 * MIN;

export default defineVendorDriver("chronovm", {
	provenance: CHRONOVM_PROVENANCE,
	sandboxId: CHRONOVM_SANDBOX_ID,
	// The `smp-4vcpu` template accepts requested vcpus/mem_mib, so both axes map; disk is proven
	// after boot against the 40 GiB sparse root.
	coverage: coverage({
		vcpus: "mapped",
		memoryGb: "mapped",
		diskGb: { capacityAtLeast: TARGET_SPEC.diskGb },
	}),
	execution: { syncCapMs: EXEC_TIMEOUT_MS, durable: "native-launch" },
	// Create (15m), readiness (10m), cleanup (2m), and the disk proof + teardown margin.
	createBudget: {
		owner: "harness",
		timeoutMs: CREATE_TIMEOUT_MS + READY_TIMEOUT_MS + DELETE_TIMEOUT_MS,
	},
	timing: {
		pollMs: 2_000,
		readyTimeoutMs: READY_TIMEOUT_MS,
		controlTimeoutMs: CONTROL_TIMEOUT_MS,
		inventoryTimeoutMs: CONTROL_TIMEOUT_MS,
		snapshotTimeoutMs: CONTROL_TIMEOUT_MS,
		deleteTimeoutMs: DELETE_TIMEOUT_MS,
	},
	// The sandbox name carries the attempt's UUID; `get` is by id, so recovery scans the listing.
	markerKey: "name",
	markerSpelling: CHRONOVM_NAME,
	recovery: { provesAbsence: false },
	vendor: ({ env, resolvedArtifact }) =>
		chronovmVendor({ env, resolvedArtifact }, globalThis.fetch, CHRONOVM_API),
});

export { CHRONOVM_SANDBOX_ID };
