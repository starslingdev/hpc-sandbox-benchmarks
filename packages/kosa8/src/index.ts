// The kosa8 DriverModule: the kit's driver over the adapter, bound to the real transport here and
// nowhere else. Tests lower the same module over a fake router through `vendorDriver`.

import { defineVendorDriver, mapped } from "@sandbox-benchmarks/driver/vendor";
import { KOSA8_PROVENANCE } from "./provenance.ts";
import {
	CONTROL_TIMEOUT_MS,
	EXEC_TIMEOUT_MS,
	KOSA8_SANDBOX_ID,
	kosa8Vendor,
	unsupportedReason,
} from "./vendor.ts";

export { KOSA8_PROVENANCE, KOSA8_SANDBOX_ID };

const MIN = 60_000;
/** A sized create boots cold; the first on a host also pulls the multi-GB toolchain image (~75 s). */
const READY_TIMEOUT_MS = 15 * MIN;
const DELETE_TIMEOUT_MS = 3 * MIN;

export default defineVendorDriver("kosa8", {
	provenance: KOSA8_PROVENANCE,
	sandboxId: KOSA8_SANDBOX_ID,
	// CPU and memory map onto one of the fixed sizes and disk onto `disk_gb`; `prepare` proves the
	// reported allocation, and the kit's `df` proves the disk in the guest.
	coverage: mapped(),
	unsupported: ({ spec }) => unsupportedReason(spec),
	diskProof: { allowanceRatio: 0.03 },
	// A buffered exec is held to 90 s; long steps run as native background commands.
	execution: { syncCapMs: MIN, durable: "native-launch" },
	// Every bound one create can spend: the POST, readiness, the exec-backed disk proof, and teardown.
	createBudget: {
		owner: "harness",
		timeoutMs: CONTROL_TIMEOUT_MS + READY_TIMEOUT_MS + 2 * EXEC_TIMEOUT_MS + DELETE_TIMEOUT_MS,
	},
	timing: {
		pollMs: 2_000,
		readyTimeoutMs: READY_TIMEOUT_MS,
		deleteTimeoutMs: DELETE_TIMEOUT_MS,
		controlTimeoutMs: CONTROL_TIMEOUT_MS,
	},
	// Each create is named by its marker, and the list filters by exact name.
	markerKey: "name",
	// A create whose response was lost may still allocate; an empty listing proves nothing yet.
	recovery: { provesAbsence: false },
	vendor: (context) => kosa8Vendor(context, globalThis.fetch),
});
