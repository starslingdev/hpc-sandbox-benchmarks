import type { DriverContext } from "@sandbox-benchmarks/driver";
import type { E2bProtocolSdk } from "@sandbox-benchmarks/driver/vendor/e2b-protocol";
import { e2bProtocolVendor } from "@sandbox-benchmarks/driver/vendor/e2b-protocol";
import type { Sandbox } from "e2b";

export function beadVendor(
	sdk: E2bProtocolSdk<Sandbox>,
	{ env }: Pick<DriverContext<"bead">, "env">,
) {
	const apiKey = env.BEAD_API_KEY;
	if (!apiKey) throw new Error("BEAD_API_KEY is required");
	return e2bProtocolVendor(sdk, {
		vendor: "bead",
		apiKey,
		domain: "bead.run",
		template: "base",
		cpuCount: 4,
		signals: true,
	});
}
