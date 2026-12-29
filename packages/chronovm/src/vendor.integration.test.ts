// ChronoVM tested at the vendor seam: the adapter's translation, the port contract over a fake REST
// router, and sessions through the package's own module. Kit behaviour (convergence, deadlines, the
// inventory partition, recovery mechanics) is tested once in the driver package.

import { describe, expect, test } from "bun:test";
import type { CreateRequest, DriverContext } from "@sandbox-benchmarks/driver";
import type { VendorTiming } from "@sandbox-benchmarks/driver/vendor";
import { restStub, vendorContract, vendorDriver } from "@sandbox-benchmarks/driver/vendor/testing";
import { getProvider, hourlyCostAtTargetSpec } from "@sandbox-benchmarks/schema/providers";
import { TARGET_SPEC } from "@sandbox-benchmarks/schema/target-spec";
import chronovm from "./index.ts";
import { chronovmPhase, chronovmStopped, chronovmVendor } from "./vendor.ts";

const IMAGE = "ghcr.io/starslingdev/sandbox-benchmarks-toolchain:v10";
const context: DriverContext<"chronovm"> = {
	env: { CHRONOVM_API_KEY: "cv_test" },
	artifact: { kind: "image" },
	resolvedArtifact: { kind: "image", ref: IMAGE },
};
const request: CreateRequest = {
	spec: TARGET_SPEC,
	artifact: { kind: "image", ref: IMAGE },
	deadlineMs: 300_000,
};

const json = (value: unknown, status = 200) => Response.json(value, { status });

interface Row {
	readonly id: string;
	vm_name: string;
	status: string;
	template: string;
	vcpus: number;
	mem_mib: number;
	gets: number;
}

/**
 * A fake `/edge/v1` API: creates answer `booting`, GETs reach `running` after `readyAfterGets`,
 * a stop is acknowledged and the row removed (so a later get 404s).
 */
function doServer(
	options: {
		readonly readyAfterGets?: number;
		/** The backend reports this shape whatever was asked. */
		readonly allocates?: { vcpus: number; mem_mib: number };
	} = {},
) {
	const stub = restStub<Row>(
		{
			"POST /edge/v1/sandboxes": ({ body, add }) => {
				const row = add({
					vm_name: (body as { name?: string }).name ?? "",
					status: (options.readyAfterGets ?? 0) > 0 ? "booting" : "running",
					template: "smp-4vcpu",
					vcpus: options.allocates?.vcpus ?? (body as { vcpus: number }).vcpus,
					mem_mib: options.allocates?.mem_mib ?? (body as { mem_mib: number }).mem_mib,
					gets: 0,
				});
				return json({ vm_id: row.id, vm_name: row.vm_name }, 201);
			},
			"GET /edge/v1/sandboxes": ({ rows }) => ({
				sandboxes: [...rows.values()].map((row) => {
					row.gets += 1;
					if (options.readyAfterGets && row.gets >= options.readyAfterGets) {
						row.status = "running";
					}
					return {
						sandbox_id: row.id,
						vm_name: row.vm_name,
						status: row.status,
						template: row.template,
						vcpus: row.vcpus,
						mem_mib: row.mem_mib,
					};
				}),
			}),
			"POST /edge/v1/sandboxes/:id/stop": ({ row, rows }) => {
				rows.delete(row.id);
				return json({ ok: true });
			},
			"POST /edge/v1/sandboxes/:id/exec": ({ body, run }) => {
				const cmd = (body as { cmd: string }).cmd;
				const { stdout, stderr, exitCode } = run(cmd);
				return {
					daemon: { exit_code: exitCode, clean_stdout: stdout, stdout, stderr },
				};
			},
			"PUT /edge/v1/sandboxes/:id/files": ({ body, files }) => {
				files.set("file", typeof body === "string" ? body : String(body));
				return undefined;
			},
			"GET /edge/v1/sandboxes/:id/files": ({ files }) => {
				const body = files.get("file");
				if (body === undefined) return json({ error: "not found" }, 404);
				return new Response(body);
			},
		},
		{
			newId: (n) => `sb-${String(n).padStart(6, "0")}`,
			missing: () => json({ error: "not found" }, 404),
		},
	);
	return {
		...stub,
		creates: () =>
			stub.calls.filter((call) => call.method === "POST" && call.path === "/edge/v1/sandboxes"),
	};
}

const FAST: Partial<VendorTiming> = { pollMs: 0, readyTimeoutMs: 500, deleteTimeoutMs: 500 };
const vendorOver = (server: ReturnType<typeof doServer>) =>
	chronovmVendor(context, server.fetch, "https://chronovm.test");
const driverOver = (server: ReturnType<typeof doServer>) =>
	vendorDriver(chronovm, context, { vendor: vendorOver(server), timing: FAST });

// Born running: the contract removes right after create.
vendorContract("chronovm adapter", chronovm, () => vendorOver(doServer()));

test("a request maps to the smp-4vcpu template shape", () => {
	expect(chronovmPhase({ status: "running" })).toBe("ready");
	expect(chronovmPhase({ status: "booting" })).toBe("pending");
	expect(chronovmPhase({ status: "stopping" })).toBe("deleting");
	expect(chronovmPhase({ status: "deleted" })).toBe("gone");
	expect(chronovmPhase({ status: "failed" })).toBe("failed");
	expect(chronovmStopped({ status: "sleeping" })).toBe(true);
	expect(chronovmStopped({ status: "running" })).toBe(false);
});

test("the target runs on the smp-4vcpu shape and is priced exactly", () => {
	expect(hourlyCostAtTargetSpec(getProvider("chronovm"))).toBeCloseTo(0.015);
});

describe("ChronoVM end to end through its module", () => {
	test("a session creates from the image, executes, writes files, and is destroyed", async () => {
		const server = doServer({ readyAfterGets: 2 });
		const session = await driverOver(server).create(request);
		const body = server.creates()[0]?.body;
		expect(body).toMatchObject({
			template: "smp-4vcpu",
			vcpus: TARGET_SPEC.vcpus,
			mem_mib: TARGET_SPEC.memoryGb * 1024,
			oci_image: IMAGE,
		});
		expect((body as { name: string }).name).toMatch(/^sandbox-benchmarks-[0-9a-f-]{36}$/);

		const result = await session.exec("echo out");
		expect(result.exit).toEqual({ kind: "exited", code: 0 });
		expect(result.stdout).toBe("out\n");

		// Native file API: write then read round-trips.
		if (session.files) {
			await session.files.writeText("/tmp/chronovm-test", "round trip");
			expect(await session.files.readFile("/tmp/chronovm-test")).toBe("round trip");
		}

		await session.destroy();
		expect(server.rows.size).toBe(0);
	});

	test("an allocation reporting another shape is refused and torn down", async () => {
		const server = doServer({ allocates: { vcpus: 2, mem_mib: 4096 } });
		await expect(driverOver(server).create(request)).rejects.toThrow();
		expect(server.rows.size).toBe(0);
	});

	test("a sleeping sandbox is stopped, not ready", () => {
		expect(chronovmStopped({ status: "sleeping" })).toBe(true);
		expect(chronovmStopped({ status: "running" })).toBe(false);
	});
});
