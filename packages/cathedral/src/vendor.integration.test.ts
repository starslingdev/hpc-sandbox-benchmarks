// Cathedral tested at the vendor seam: translation, the port contract over a fake REST router,
// end-to-end sessions through the package's own DriverModule, and provider-reported cost evidence.

import { describe, expect, test } from "bun:test";
import type { CreateRequest, DriverContext } from "@sandbox-benchmarks/driver";
import type { VendorTiming } from "@sandbox-benchmarks/driver/vendor";
import { restStub, vendorContract, vendorDriver } from "@sandbox-benchmarks/driver/vendor/testing";
import { getProvider, hourlyCostAtTargetSpec } from "@sandbox-benchmarks/schema/providers";
import { TARGET_SPEC } from "@sandbox-benchmarks/schema/target-spec";
import cathedral from "./index.ts";
import {
	CATHEDRAL_MARKER_LABEL,
	cathedralPhase,
	cathedralVendor,
	coveringSize,
	maxSpendUsdFor,
} from "./vendor.ts";

const IMAGE = "ghcr.io/starslingdev/sandbox-benchmarks-toolchain:v10";
const MARKER = "benchmark-00000000-0000-4000-8000-000000000001";
const context: DriverContext<"cathedral"> = {
	env: { CATHEDRAL_API_KEY: "test-cathedral-api-key" },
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
	readonly template: string;
	readonly hardware: string;
	readonly resources: { cpu: number; memory_gib: number; disk_gib: number };
	readonly labels: Record<string, string>;
	state: string;
	gets: number;
}

const RESOURCES_BY_TEMPLATE: Record<string, { cpu: number; memory_gib: number; disk_gib: number }> =
	{
		"sealed-1x2": { cpu: 1, memory_gib: 2, disk_gib: 50 },
		"sealed-2x4": { cpu: 2, memory_gib: 4, disk_gib: 50 },
		"sealed-4x8": { cpu: 4, memory_gib: 8, disk_gib: 50 },
		"sealed-6x12": { cpu: 6, memory_gib: 12, disk_gib: 50 },
		"sealed-8x16": { cpu: 8, memory_gib: 16, disk_gib: 50 },
		"sealed-12x24": { cpu: 12, memory_gib: 24, disk_gib: 50 },
	};

/**
 * A fake `/v1/sandboxes` API: creates answer 202 (`creating` or `running`), GETs reach `running`
 * after `readyAfterGets`, DELETE answers 202 (`deleting`) and the next GET settles at `deleted`
 * (retained tombstone, hidden from default list).
 */
function cathedralServer(
	options: {
		readonly readyAfterGets?: number;
		readonly ambiguousFirstCreate?: boolean;
		readonly allocates?: { cpu: number; memory_gib: number; disk_gib: number };
		readonly hardware?: string;
		readonly execRateLimited?: number;
		readonly truncate?: boolean;
		readonly timedOut?: boolean;
	} = {},
) {
	let firstCreate = true;
	let throttled = options.execRateLimited ?? 0;
	const toView = (row: Row) => ({
		id: row.id,
		state: row.state,
		template: row.template,
		hardware: row.hardware,
		sealed: row.hardware === "amd_sev_snp",
		resources: row.resources,
		labels: row.labels,
		error: null,
		error_code: null,
		cleanup_state: row.state === "deleted" ? "clean" : "none",
	});
	const stub = restStub<Row>(
		{
			"POST /v1/sandboxes": ({ body, add }) => {
				const template = String(body.template ?? "sealed-4x8");
				const resources = options.allocates ??
					(body.resources as Row["resources"] | undefined) ??
					RESOURCES_BY_TEMPLATE[template] ?? { cpu: 4, memory_gib: 8, disk_gib: 50 };
				const row = add({
					template,
					hardware: options.hardware ?? String(body.required_hardware ?? "amd_sev_snp"),
					resources,
					labels: (body.labels as Record<string, string>) ?? {},
					state: (options.readyAfterGets ?? 0) > 0 ? "creating" : "running",
					gets: 0,
				});
				const first = firstCreate;
				firstCreate = false;
				if (first && options.ambiguousFirstCreate)
					throw new TypeError("connection closed after remote acceptance");
				return json(toView(row), 202);
			},
			"GET /v1/sandboxes": ({ rows, url }) => {
				const labelFilters = url.searchParams.getAll("label");
				const offset = Number(url.searchParams.get("offset") ?? "0");
				const limit = Number(url.searchParams.get("limit") ?? "100");
				const filtered = [...rows.values()]
					.filter((row) => row.state !== "deleted")
					.filter((row) =>
						labelFilters.every((filter) => {
							const eq = filter.indexOf("=");
							if (eq < 0) return false;
							return row.labels[filter.slice(0, eq)] === filter.slice(eq + 1);
						}),
					);
				const slice = filtered.slice(offset, offset + limit);
				return {
					sandboxes: slice.map(toView),
					has_more: offset + slice.length < filtered.length,
				};
			},
			"GET /v1/sandboxes/:id": ({ row }) => {
				if (row.state === "deleting") {
					row.state = "deleted";
					return toView(row);
				}
				row.gets += 1;
				if (row.state === "creating" && row.gets >= (options.readyAfterGets ?? 0)) {
					row.state = "running";
				}
				return toView(row);
			},
			"DELETE /v1/sandboxes/:id": ({ row }) => {
				if (row.state !== "deleted") row.state = "deleting";
				return json(toView(row), 202);
			},
			"POST /v1/sandboxes/:id/exec": ({ body, run }) => {
				if (throttled > 0) {
					throttled -= 1;
					return json(
						{ detail: { error: "rate_limited", message: "too many requests", retry_after_s: 1 } },
						429,
					);
				}
				const argv = (body as { command: string[] }).command;
				const shell = argv.at(-1) ?? "";
				if (shell === "fixture") {
					return {
						exit_code: 7,
						stdout: "out\n",
						stderr: "err\n",
						duration_ms: 12,
						stdout_truncated: false,
						stderr_truncated: false,
						timed_out: false,
					};
				}
				const { stdout, stderr, exitCode } = run(shell);
				return {
					exit_code: exitCode,
					stdout,
					stderr,
					duration_ms: 10,
					stdout_truncated: options.truncate ?? false,
					stderr_truncated: false,
					timed_out: options.timedOut ?? false,
				};
			},
		},
		{
			newId: (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
			missing: () => json({ detail: { error: "sandbox_not_found", message: "not found" } }, 404),
		},
	);
	return {
		...stub,
		creates: () =>
			stub.calls.filter((call) => call.method === "POST" && call.path === "/v1/sandboxes"),
		liveCount: () => [...stub.rows.values()].filter((row) => row.state !== "deleted").length,
	};
}

const FAST: Partial<VendorTiming> = { pollMs: 0, readyTimeoutMs: 500, deleteTimeoutMs: 500 };
const noDelay = () => Promise.resolve();
const vendorOver = (server: ReturnType<typeof cathedralServer>) =>
	cathedralVendor(context, server.fetch, noDelay);
const driverOver = (server: ReturnType<typeof cathedralServer>) =>
	vendorDriver(cathedral, context, { vendor: vendorOver(server), timing: FAST });

vendorContract("cathedral adapter", cathedral, () => vendorOver(cathedralServer()));

test("a request maps to the smallest sealed shape covering vCPU, memory, and disk", () => {
	expect(coveringSize({ vcpus: 4, memoryGb: 8, diskGb: 40 })?.template).toBe("sealed-4x8");
	expect(coveringSize({ vcpus: 2, memoryGb: 4, diskGb: 50 })?.template).toBe("sealed-2x4");
	expect(coveringSize({ vcpus: 1, memoryGb: 8, diskGb: 40 })?.template).toBe("sealed-4x8");
	expect(coveringSize({ vcpus: 16, memoryGb: 32, diskGb: 40 })).toBeUndefined();
	expect(coveringSize({ vcpus: 4, memoryGb: 8, diskGb: 120 })).toBeUndefined();
});

test("the target runs on sealed-4x8 and is priced at exactly $0.02/hr", () => {
	expect(coveringSize(TARGET_SPEC)).toMatchObject({
		template: "sealed-4x8",
		vcpus: 4,
		memoryGb: 8,
		diskGb: 50,
		hourlyRateUsd: 0.02,
	});
	expect(hourlyCostAtTargetSpec(getProvider("cathedral"))).toBeCloseTo(0.02, 12);
	expect(maxSpendUsdFor(0.02, 3 * 3600)).toBe("0.09");
});

test("phases map creating, running, deleting, deleted, and failed cleanly", () => {
	expect(cathedralPhase({ state: "creating" })).toBe("pending");
	expect(cathedralPhase({ state: "pending" })).toBe("pending");
	expect(cathedralPhase({ state: "running" })).toBe("ready");
	expect(cathedralPhase({ state: "deleting" })).toBe("deleting");
	expect(cathedralPhase({ state: "deleted" })).toBe("gone");
	expect(cathedralPhase({ state: "failed" })).toBe("failed");
});

test("a request that reached no HTTP status is transient, so teardown retries", () => {
	const { transient } = vendorOver(cathedralServer()).control;
	expect(transient?.(new TypeError("connection reset"))).toBe(true);
	expect(transient?.(new DOMException("bound expired", "TimeoutError"))).toBe(true);
	expect(transient?.(new DOMException("caller cancelled", "AbortError"))).toBe(false);
});

describe("Cathedral end to end through its module", () => {
	test("a session creates sealed-4x8 on amd_sev_snp from the image, executes, and is destroyed", async () => {
		const server = cathedralServer({ readyAfterGets: 2 });
		const session = await driverOver(server).create(request);
		const createCall = server.creates()[0];
		const body = createCall?.body as Record<string, unknown>;
		expect(createCall?.headers.get("prefer")).toBe("respond-async");
		expect(createCall?.headers.get("idempotency-key")).toMatch(/^benchmark-[0-9a-f-]{36}$/);
		expect(body).toMatchObject({
			required_hardware: "amd_sev_snp",
			template: "sealed-4x8",
			image: IMAGE,
			network: "internet",
			lifetime_seconds: 10_800,
			max_spend_usd: "0.09",
		});
		const labels = body.labels as Record<string, string>;
		expect(labels[CATHEDRAL_MARKER_LABEL]).toMatch(/^benchmark-[0-9a-f-]{36}$/);
		expect(labels.suite).toBe("sandbox-benchmarks");

		const result = await session.exec("fixture");
		expect(result.exit).toEqual({ kind: "exited", code: 7 });
		expect([result.stdout, result.stderr]).toEqual(["out\n", "err\n"]);
		expect(session.files).toBeUndefined();

		await session.destroy();
		expect(server.liveCount()).toBe(0);
	});

	test("a request no sealed shape covers is refused before any vendor call", async () => {
		const server = cathedralServer();
		await expect(
			driverOver(server).create({ ...request, spec: { ...TARGET_SPEC, vcpus: 32, memoryGb: 64 } }),
		).rejects.toMatchObject({ code: "invalid-create-request" });
		expect(server.calls).toEqual([]);
	});

	test("an allocation reporting undersized resources or non-SEV-SNP hardware is torn down", async () => {
		const undersized = cathedralServer({ allocates: { cpu: 2, memory_gib: 4, disk_gib: 50 } });
		await expect(driverOver(undersized).create(request)).rejects.toThrow();
		expect(undersized.liveCount()).toBe(0);

		const wrongHardware = cathedralServer({ hardware: "standard" });
		await expect(driverOver(wrongHardware).create(request)).rejects.toThrow();
		expect(wrongHardware.liveCount()).toBe(0);
	});

	test("a rate-limited exec retries after backoff", async () => {
		const session = await driverOver(cathedralServer({ execRateLimited: 2 })).create(request);
		expect((await session.exec("fixture")).exit).toEqual({ kind: "exited", code: 7 });
		await session.destroy();
	});

	test("truncated output is rejected and timed_out omits exitCode", async () => {
		const truncated = vendorOver(cathedralServer({ truncate: true }));
		const created = await truncated.control.create({ request, marker: MARKER }, op);
		await expect(truncated.data.exec(created.raw, "echo hi")).rejects.toThrow("truncated");

		const timedOut = vendorOver(cathedralServer({ timedOut: true }));
		const created2 = await timedOut.control.create({ request, marker: MARKER }, op);
		const outcome = await timedOut.data.exec(created2.raw, "echo hi");
		expect(outcome.exitCode).toBeUndefined();
	});

	test("an ambiguous create is found by its marker label and deleted", async () => {
		const server = cathedralServer({ ambiguousFirstCreate: true });
		await expect(driverOver(server).create(request)).rejects.toMatchObject({
			code: "create-failed",
		});
		expect(server.liveCount()).toBe(0);
	});
});

describe("Cathedral provider-reported cost evidence", () => {
	test("records settled USD spend and running seconds from /v1/sandboxes/{id}/usage", async () => {
		const id = "00000000-0000-4000-8000-000000000099";
		let reads = 0;
		const server = Bun.serve({
			port: 0,
			fetch(req) {
				const url = new URL(req.url);
				if (url.pathname === `/v1/sandboxes/${id}/usage`) {
					reads += 1;
					return Response.json({
						sandbox_id: id,
						state: "deleted",
						template: "sealed-4x8",
						hourly_rate_usd: "0.02",
						running_seconds: "18.5",
						cost_usd: "0.000103",
						estimated: reads === 1,
						schema: "cathedral_sandbox_usage_v1",
					});
				}
				return Response.json({ detail: "not found" }, { status: 404 });
			},
		});
		try {
			const costEvidence = cathedral.costEvidence;
			expect(costEvidence).toBeDefined();
			const result = await costEvidence?.captureAfterTeardown(
				{
					providerId: "cathedral",
					cell: {
						runId: "test-run",
						providerId: "cathedral",
						suite: "cpu-node",
						replicateIndex: 0,
					},
					sandboxId: id,
					teardown: { completed: true, attemptedAt: new Date().toISOString() },
				},
				{ CATHEDRAL_API_KEY: "test-cathedral-api-key", CATHEDRAL_API_BASE: server.url.origin },
			);
			expect(result?.kind).toBe("observed");
			if (result?.kind === "observed") {
				expect(result.source).toBe("provider_reported");
				expect(result.amount).toBeCloseTo(0.000103, 9);
				expect(result.usage).toContainEqual({
					resource: "wall_seconds",
					quantity: 18.5,
					unit: "s",
				});
			}
			expect(reads).toBeGreaterThanOrEqual(3);
		} finally {
			server.stop(true);
		}
	});

	test("records missing cost evidence when teardown was not confirmed", async () => {
		const result = await cathedral.costEvidence?.captureAfterTeardown(
			{
				providerId: "cathedral",
				cell: { runId: "test-run", providerId: "cathedral", suite: "cpu-node", replicateIndex: 0 },
				sandboxId: "00000000-0000-4000-8000-000000000099",
				teardown: { completed: false, attemptedAt: new Date().toISOString() },
			},
			{ CATHEDRAL_API_KEY: "test-cathedral-api-key" },
		);
		expect(result).toMatchObject({
			kind: "missing",
			reason: "sandbox_teardown_unconfirmed",
		});
	});
});
