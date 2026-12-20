import type { Sandbox } from "@beadrun/sdk/sandbox";
import type { DriverContext } from "@sandbox-benchmarks/driver";
import type { E2bProtocolSdk } from "@sandbox-benchmarks/driver/vendor/e2b-protocol";
import { e2bProtocolVendor } from "@sandbox-benchmarks/driver/vendor/e2b-protocol";

const BEAD_DOMAIN = "bead.run";

export function beadVendor(
	sdk: E2bProtocolSdk<Sandbox>,
	{ env }: Pick<DriverContext<"bead">, "env">,
) {
	const apiKey = env.BEAD_API_KEY;
	if (!apiKey) throw new Error("BEAD_API_KEY is required");

	const beadSdk: E2bProtocolSdk<Sandbox> = {
		Sandbox: {
			create: (template, options) => {
				const createOptions = { ...options, cpuCount: 4 } as Parameters<
					typeof sdk.Sandbox.create
				>[1];
				return sdk.Sandbox.create(template, createOptions);
			},
			getInfo: (id, options) => sdk.Sandbox.getInfo(id, options),
			kill: (id, options) => sdk.Sandbox.kill(id, options),
			list: (options) => sdk.Sandbox.list(options),
		},
		SandboxNotFoundError: sdk.SandboxNotFoundError,
		AuthenticationError: sdk.AuthenticationError,
		InvalidArgumentError: sdk.InvalidArgumentError,
		RateLimitError: sdk.RateLimitError,
	};
	return e2bProtocolVendor(beadSdk, {
		vendor: "bead",
		apiKey,
		domain: BEAD_DOMAIN,
		template: "base",
		signals: true,
	});
}
