import type { DriverContext } from "@sandbox-benchmarks/driver";
import type { E2bProtocolSdk } from "@sandbox-benchmarks/driver/vendor/e2b-protocol";
import { e2bProtocolVendor } from "@sandbox-benchmarks/driver/vendor/e2b-protocol";
import type { Sandbox } from "e2b";

const BEAD_DOMAIN = "bead.run";
const BEAD_API_URL = "https://api.bead.run";

export function beadVendor(
	sdk: E2bProtocolSdk<Sandbox>,
	{ env }: Pick<DriverContext<"bead">, "env">,
) {
	const apiKey = env.BEAD_API_KEY;
	if (!apiKey) throw new Error("BEAD_API_KEY is required");
	if (env.E2B_SANDBOX_URL !== undefined)
		throw new Error("E2B_SANDBOX_URL must be unset when using bead");

	const beadConnection = {
		apiKey,
		domain: BEAD_DOMAIN,
		apiUrl: BEAD_API_URL,
		debug: false,
	};
	const route = <T extends object>(options: T) => ({ ...options, ...beadConnection });
	const beadSdk: E2bProtocolSdk<Sandbox> = {
		Sandbox: {
			create: (template, options) => {
				const beadOptions = route({ ...options, cpuCount: 4 });
				return sdk.Sandbox.create(template, beadOptions);
			},
			getInfo: (id, options) => sdk.Sandbox.getInfo(id, route(options)),
			kill: (id, options) => sdk.Sandbox.kill(id, route(options)),
			list: (options) => {
				const paginator = sdk.Sandbox.list(route(options));
				return {
					get hasNext() {
						return paginator.hasNext;
					},
					get nextToken() {
						return paginator.nextToken;
					},
					nextItems: (nextOptions) =>
						paginator.nextItems(
							nextOptions === undefined ? route({}) : route(nextOptions),
						),
				};
			},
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
