// The Cathedral DriverModule: the kit's driver over the adapter, bound to the real transport
// here and nowhere else. Tests lower the same module over a fake router through `vendorDriver`.

import { billingJson, coverage, defineVendorDriver } from "@sandbox-benchmarks/driver/vendor";
import { TARGET_SPEC } from "@sandbox-benchmarks/schema/target-spec";
import { type } from "arktype";
import { CATHEDRAL_PROVENANCE } from "./provenance.ts";
import {
	CATHEDRAL_MARKER_LABEL,
	CATHEDRAL_SANDBOX_ID,
	CONTROL_TIMEOUT_MS,
	CREATE_TIMEOUT_MS,
	cathedralApiBase,
	cathedralVendor,
	coveringSize,
	EXEC_TIMEOUT_MS,
	OFFERED_SIZES,
} from "./vendor.ts";

export { CATHEDRAL_PROVENANCE, CATHEDRAL_SANDBOX_ID };

/** Creating includes pulling the multi-GB toolchain image on a cold sealed host. */
const READY_TIMEOUT_MS = 10 * 60_000;
/** Teardown runs durable cleanup and transitions the sandbox to `deleted`. */
const DELETE_TIMEOUT_MS = 3 * 60_000;

const usageSchema = type({
	sandbox_id: "string >= 1",
	cost_usd: "string >= 1",
	running_seconds: "string >= 1",
	estimated: "boolean",
}).onUndeclaredKey("ignore");

export default defineVendorDriver("cathedral", {
	provenance: CATHEDRAL_PROVENANCE,
	sandboxId: CATHEDRAL_SANDBOX_ID,
	// CPU and memory map onto fixed sealed shapes (`prepare` verifies reported resources and
	// `amd_sev_snp` hardware). Every sealed shape includes 50 GiB disk (clearing the 40 GB target)
	// and disk is proven in-guest after boot.
	coverage: coverage({
		vcpus: "mapped",
		memoryGb: "mapped",
		diskGb: { capacityAtLeast: TARGET_SPEC.diskGb },
	}),
	unsupported: ({ spec }) =>
		coveringSize(spec)
			? undefined
			: `no Cathedral sealed shape covers ${spec.vcpus} vCPU / ${spec.memoryGb} GiB / ${spec.diskGb ?? 0} GiB (offered: ${OFFERED_SIZES}, max 100 GiB disk)`,
	diskProof: { allowanceRatio: 0.03 },
	// Sync exec is capped at 45s by the API; longer steps detach and poll over short execs.
	execution: { syncCapMs: 30_000, durable: "shell-detach" },
	// Every bound one create can spend: POST, readiness, disk proof, and teardown.
	createBudget: {
		owner: "harness",
		timeoutMs: CREATE_TIMEOUT_MS + READY_TIMEOUT_MS + 2 * EXEC_TIMEOUT_MS + DELETE_TIMEOUT_MS,
	},
	timing: {
		pollMs: 2_000,
		readyTimeoutMs: READY_TIMEOUT_MS,
		deleteTimeoutMs: DELETE_TIMEOUT_MS,
		controlTimeoutMs: CONTROL_TIMEOUT_MS,
	},
	billing: {
		operation: "GET /v1/sandboxes/{sandbox_id}/usage",
		read: async ({ id, env, signal }) => {
			const usage = await billingJson(
				`${cathedralApiBase(env)}/v1/sandboxes/${encodeURIComponent(id)}/usage`,
				{ headers: { Authorization: `Bearer ${env.CATHEDRAL_API_KEY}` }, signal },
				usageSchema,
			);
			if (usage.sandbox_id !== id) {
				return {
					missing: "invalid_provider_response",
					detail: `Cathedral usage endpoint returned sandbox_id ${usage.sandbox_id} for ${id}`,
					evidence: usage,
				};
			}
			if (usage.estimated) {
				return { pending: "The sandbox's bill is still accruing.", evidence: usage };
			}
			const usd = Number(usage.cost_usd);
			const seconds = Number(usage.running_seconds);
			if (!Number.isFinite(usd) || usd < 0 || !Number.isFinite(seconds) || seconds < 0) {
				return {
					missing: "invalid_provider_response",
					detail: `Invalid Cathedral usage figures (cost_usd=${usage.cost_usd}, running_seconds=${usage.running_seconds})`,
					evidence: usage,
				};
			}
			return {
				usd,
				...(seconds > 0 && { seconds }),
				evidence: usage,
			};
		},
	},
	markerKey: CATHEDRAL_MARKER_LABEL,
	// A create whose response was lost may still allocate; an empty listing proves nothing yet.
	recovery: { provesAbsence: false },
	vendor: (context) => cathedralVendor(context, globalThis.fetch),
});
