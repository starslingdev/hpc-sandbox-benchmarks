// kosa8 tested at the vendor seam: the adapter's translation, the port contract over a fake REST
// router, and sessions through the package's own module. Kit behaviour (convergence, deadlines, the
// inventory partition, recovery mechanics) is tested once in the driver package.

import { describe, expect, test } from "bun:test";
import type { CreateRequest, DriverContext } from "@sandbox-benchmarks/driver";
import type { VendorTiming } from "@sandbox-benchmarks/driver/vendor";
import { restStub, vendorContract, vendorDriver } from "@sandbox-benchmarks/driver/vendor/testing";
import { TARGET_SPEC } from "@sandbox-benchmarks/schema/target-spec";
import kosa8 from "./index.ts";
import { Kosa8Error, kosa8Phase, kosa8Vendor, refused, sizeKey } from "./vendor.ts";

const IMAGE = "ghcr.io/starslingdev/sandbox-benchmarks-toolchain:v10";
const MARKER = "benchmark-00000000-0000-4000-8000-000000000001";
const context: DriverContext<"kosa8"> = {
	env: { KOSA8_API_KEY: "k8_test" },
	artifact: { kind: "image" },
	resolvedArtifact: { kind: "image", ref: IMAGE },
};
const request: CreateRequest = {
	spec: TARGET_SPEC,
	artifact: { kind: "image", ref: IMAGE },
	deadlineMs: 300_000,
};
const op = { signal: new AbortController().signal };

const json = (value: unknown, status = 200) => Response.json(value, { status });

interface Row {
	readonly id: string;
	readonly name: string;
	state: string;
	cpus: number;
	mem_mb: number;
	disk_gb: number | null;
	gets: number;
}

/** A fake `/v1/sandboxes` API: creates answer 202 `creating`, GETs reach `running`, DELETE is final. */
function kosa8Server(
	options: {
		readonly readyAfterGets?: number;
		/** The first create allocates and then loses its response. */
		readonly ambiguousFirstCreate?: boolean;
		/** The backend reports this size whatever was asked. */
		readonly allocates?: { cpus: number; mem_mb: number };
		/** Every create is refused with this status and error code. */
		readonly refuse?: { status: number; error: string };
		readonly truncate?: boolean;
	} = {},
) {
	let firstCreate = true;
	const view = ({ id, name, state, cpus, mem_mb, disk_gb }: Row) => ({
		id,
		name,
		state,
		cpus,
		mem_mb,
		disk_gb,
		image: IMAGE,
		labels: { purpose: "sandbox-benchmarks" },
	});
	const stub = restStub<Row>(
		{
			"POST /v1/sandboxes": ({ body, add }) => {
				if (options.refuse)
					return json({ error: options.refuse.error, message: "refused" }, options.refuse.status);
				const [cpus = 0, gib = 0] = String(body.size).split("x").map(Number);
				const row = add({
					name: body.name,
					state: (options.readyAfterGets ?? 0) > 0 ? "creating" : "running",
					cpus: options.allocates?.cpus ?? cpus,
					mem_mb: options.allocates?.mem_mb ?? gib * 1024,
					disk_gb: body.disk_gb ?? 32,
					gets: 0,
				});
				const first = firstCreate;
				firstCreate = false;
				if (first && options.ambiguousFirstCreate)
					throw new TypeError("connection closed after remote acceptance");
				return json({ sandbox: view(row) }, 202);
			},
			"GET /v1/sandboxes": ({ rows, url }) => {
				const name = url.searchParams.get("name");
				return {
					sandboxes: [...rows.values()]
						.filter((row) => name === null || row.name === name)
						.map(view),
					next_cursor: null,
				};
			},
			"GET /v1/sandboxes/:id": ({ row }) => {
				row.gets += 1;
				if (row.state === "creating" && row.gets >= (options.readyAfterGets ?? 0))
					row.state = "running";
				return { sandbox: view(row) };
			},
			"DELETE /v1/sandboxes/:id": ({ row, rows }) => {
				rows.delete(row.id);
				return { ok: true, id: row.id };
			},
			"POST /v1/sandboxes/:id/exec": ({ body, run }) => {
				const shell = (body as { cmd: string[] }).cmd.at(-1) ?? "";
				if (shell === "fixture") return { exit: 7, stdout: "out\n", stderr: "err\n" };
				const { stdout, stderr, exitCode } = run(shell);
				if (body.background) return json({ exec: { id: "bg_1", state: "exited", pid: 9 } }, 202);
				return {
					exit: exitCode,
					stdout,
					stderr,
					...(options.truncate && { stdout_truncated: true }),
				};
			},
			"GET /v1/sandboxes/:id/files": ({ url, files }) => {
				const text = files.get(url.searchParams.get("path") ?? "");
				return text === undefined
					? json({ error: "not_found", message: "no such file" }, 404)
					: new Response(text);
			},
			"PUT /v1/sandboxes/:id/files": ({ url, files, body }) => {
				files.set(url.searchParams.get("path") ?? "", String(body));
				return { ok: true };
			},
		},
		{
			newId: (n) => `sbx_test${String(n).padStart(8, "0")}`,
			diskGb: 40,
			missing: () => json({ error: "not_found", message: "no such sandbox" }, 404),
		},
	);
	return {
		...stub,
		creates: () =>
			stub.calls.filter((call) => call.method === "POST" && call.path === "/v1/sandboxes"),
	};
}

const FAST: Partial<VendorTiming> = { pollMs: 0, readyTimeoutMs: 500, deleteTimeoutMs: 500 };
const vendorOver = (server: ReturnType<typeof kosa8Server>) => kosa8Vendor(context, server.fetch);
const driverOver = (server: ReturnType<typeof kosa8Server>) =>
	vendorDriver(kosa8, context, { vendor: vendorOver(server), timing: FAST });

vendorContract("kosa8 adapter", kosa8, () => vendorOver(kosa8Server()));

test("a request maps to one of the offered sizes or none", () => {
	expect(sizeKey(TARGET_SPEC)).toBe("4x8");
	expect(sizeKey({ vcpus: 8, memoryGb: 16 })).toBe("8x16");
	expect(sizeKey({ vcpus: 4, memoryGb: 16 })).toBeUndefined();
});

test("a sleeping sandbox keeps its resources and wakes on exec, so it reads as ready", () => {
	expect(kosa8Phase({ state: "sleeping" })).toBe("ready");
	expect(kosa8Phase({ state: "creating" })).toBe("pending");
	expect(kosa8Phase({ state: "error" })).toBe("failed");
});

test("full hosts and a full account are retryable refusals; a plan limit is not", () => {
	expect(refused(new Kosa8Error(503, "no_capacity", "no room"))).toEqual({ retryable: true });
	expect(refused(new Kosa8Error(429, "quota_exceeded", "at limit"))).toEqual({ retryable: true });
	expect(refused(new Kosa8Error(402, "plan_limit", "upgrade"))).toEqual({ retryable: false });
	expect(refused(new Kosa8Error(503, "host_unavailable", "retry"))).toBeUndefined();
});

describe("kosa8 end to end through its module", () => {
	test("a session creates the target size from the image, executes, and is destroyed", async () => {
		const server = kosa8Server({ readyAfterGets: 2 });
		const session = await driverOver(server).create(request);
		const body = server.creates()[0]?.body;
		expect(body).toMatchObject({
			image: IMAGE,
			size: "4x8",
			disk_gb: 40,
			sleep_after_s: 0,
			ttl_s: 3 * 60 * 60,
			egress: { internet: true },
			labels: { purpose: "sandbox-benchmarks" },
		});
		expect((body as { name: string }).name).toMatch(/^benchmark-[0-9a-f-]{36}$/);
		expect(server.calls[0]?.headers.get("authorization")).toBe("Bearer k8_test");

		const result = await session.exec("fixture");
		expect(result.exit).toEqual({ kind: "exited", code: 7 });
		expect([result.stdout, result.stderr]).toEqual(["out\n", "err\n"]);
		await session.files?.writeText("/tmp/probe.txt", "hello");
		expect(await session.files?.readFile("/tmp/probe.txt")).toBe("hello");
		expect(await session.files?.exists("/tmp/probe.txt")).toBe(true);
		await session.destroy();
		expect(server.rows.size).toBe(0);
	});

	test("a request no size covers is refused before any vendor call", async () => {
		const server = kosa8Server();
		await expect(
			driverOver(server).create({ ...request, spec: { ...TARGET_SPEC, vcpus: 3 } }),
		).rejects.toMatchObject({ code: "invalid-create-request" });
		expect(server.calls).toEqual([]);
	});

	test("an allocation reporting another size is refused and torn down", async () => {
		const server = kosa8Server({ allocates: { cpus: 2, mem_mb: 4096 } });
		await expect(driverOver(server).create(request)).rejects.toThrow();
		expect(server.rows.size).toBe(0);
	});

	test("a refused create allocates nothing", async () => {
		const server = kosa8Server({ refuse: { status: 503, error: "no_capacity" } });
		await expect(driverOver(server).create(request)).rejects.toThrow();
		expect(server.rows.size).toBe(0);
	});

	test("truncated output is never returned as a result", async () => {
		const vendor = vendorOver(kosa8Server({ truncate: true }));
		const { raw } = await vendor.control.create({ request, marker: MARKER }, op);
		await expect(vendor.data.exec(raw, "echo hi")).rejects.toThrow("cut");
	});

	test("an ambiguous create is found by its marker name and deleted", async () => {
		const server = kosa8Server({ ambiguousFirstCreate: true });
		await expect(driverOver(server).create(request)).rejects.toMatchObject({
			code: "create-failed",
		});
		expect(server.rows.size).toBe(0);
	});
});
