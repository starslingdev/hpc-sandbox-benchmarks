import * as sdk from "@beadrun/sdk/sandbox";
import { defineVendorDriver, pinned } from "@sandbox-benchmarks/driver/vendor";
import { E2B_ATTEMPT_KEY } from "@sandbox-benchmarks/driver/vendor/e2b-protocol";
import { type } from "arktype";
import { BEAD_PROVENANCE } from "./provenance.ts";
import { beadVendor } from "./vendor.ts";

const beadSdk = { ...sdk, Sandbox: sdk.Sandbox.forBeadDomain("bead.run") };

export const BEAD_SANDBOX_ID = type(
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
);

export default defineVendorDriver("bead", {
	provenance: BEAD_PROVENANCE,
	sandboxId: BEAD_SANDBOX_ID,
	coverage: pinned(4, 8),
	// The nominal 40 GiB volume exposes 39.29 GiB after filesystem metadata.
	diskProof: { allowanceGb: 1 },
	execution: { syncCapMs: 60_000, durable: "native-launch" },
	markerKey: E2B_ATTEMPT_KEY,
	vendor: (context) => beadVendor(beadSdk, context),
});
