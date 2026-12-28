// Cathedral's vendor adapter: translation only, over the documented `/v1/sandboxes` REST API
// (https://cathedral.computer/openapi.json). Zero external SDK dependencies — talks directly to
// the API with `fetch` and parses every boundary with arktype. Readiness, cleanup confirmation,
// recovery, inventory, the file fallback, and the disk proof live in the driver kit.

import type { CreateRequest, DriverContext } from "@sandbox-benchmarks/driver";
import type { Phase, Vendor, VendorRecord } from "@sandbox-benchmarks/driver/vendor";
import {
	abortableDelay,
	bounded,
	httpClassifiers,
	httpStatus,
	isMintedMarker,
	LEAK_EXPIRY_MS,
} from "@sandbox-benchmarks/driver/vendor";
import { type } from "arktype";

export const CATHEDRAL_DEFAULT_API_BASE = "https://cathedral.computer";
/** Label carrying the kit's `benchmark-<uuid>` ownership marker on every created sandbox. */
export const CATHEDRAL_MARKER_LABEL = "sandbox-benchmarks-marker";
/** Groups benchmark sandboxes in the Cathedral console; ownership is the marker label. */
const SUITE_LABEL = "sandbox-benchmarks";
/** The bound on one control request; reads are also bounded by the kit's control timeout. */
export const CONTROL_TIMEOUT_MS = 30_000;
/**
 * Bound on `POST /v1/sandboxes`. Even with `Prefer: respond-async` (which answers 202 as soon as
 * the sandbox is reserved), allow 60s so a server-side 40s fallback never trips a client timeout.
 */
export const CREATE_TIMEOUT_MS = 60_000;
/**
 * Sync exec (`POST /v1/sandboxes/{id}/exec`) is capped at 45s by the API (422 above 45s).
 * HTTP timeout adds a 15s margin over the guest ceiling so the server's own timeout settles first.
 */
export const EXEC_TIMEOUT_SECONDS = 45;
export const EXEC_TIMEOUT_MS = (EXEC_TIMEOUT_SECONDS + 15) * 1000;
/** Maximum page size accepted by `GET /v1/sandboxes`. */
const PAGE_LIMIT = 100;
const RATE_LIMIT_ATTEMPTS = 5;
const DEFAULT_RETRY_AFTER_S = 5;
const MAX_DISK_GB = 100;

export const CATHEDRAL_SANDBOX_ID = type("string.uuid");

export interface CathedralSize {
	readonly template: string;
	readonly vcpus: number;
	readonly memoryGb: number;
	readonly diskGb: number;
	readonly hourlyRateUsd: number;
}

/**
 * Cathedral's published AMD SEV-SNP sealed-pool shapes (GET /v1/sandboxes/catalog).
 * Every shape includes 50 GiB disk at no extra charge; disk may be raised to 100 GiB.
 */
export const CATHEDRAL_SIZES: readonly CathedralSize[] = [
	{ template: "sealed-1x2", vcpus: 1, memoryGb: 2, diskGb: 50, hourlyRateUsd: 0.005 },
	{ template: "sealed-2x4", vcpus: 2, memoryGb: 4, diskGb: 50, hourlyRateUsd: 0.01 },
	{ template: "sealed-4x8", vcpus: 4, memoryGb: 8, diskGb: 50, hourlyRateUsd: 0.02 },
	{ template: "sealed-6x12", vcpus: 6, memoryGb: 12, diskGb: 50, hourlyRateUsd: 0.03 },
	{ template: "sealed-8x16", vcpus: 8, memoryGb: 16, diskGb: 50, hourlyRateUsd: 0.04 },
	{ template: "sealed-12x24", vcpus: 12, memoryGb: 24, diskGb: 50, hourlyRateUsd: 0.06 },
] as const;

export const OFFERED_SIZES = CATHEDRAL_SIZES.map(
	(size) => `${size.template} (${size.vcpus} vCPU / ${size.memoryGb} GiB)`,
).join(", ");

/** Smallest offered sealed shape covering vCPU, memory, and disk, or `undefined` if none fits. */
export function coveringSize(
	spec: Pick<CreateRequest["spec"], "vcpus" | "memoryGb" | "diskGb">,
): CathedralSize | undefined {
	if (spec.diskGb !== undefined && spec.diskGb > MAX_DISK_GB) return undefined;
	return CATHEDRAL_SIZES.find((size) => size.vcpus >= spec.vcpus && size.memoryGb >= spec.memoryGb);
}

function sizeFor(spec: CreateRequest["spec"]): CathedralSize {
	const size = coveringSize(spec);
	if (!size) throw new Error(`no Cathedral sealed shape covers the request (${OFFERED_SIZES})`);
	return size;
}

/** Compute a conservative per-sandbox spend ceiling covering the full leak-expiry lifetime. */
export function maxSpendUsdFor(hourlyRateUsd: number, lifetimeSeconds: number): string {
	const raw = hourlyRateUsd * (lifetimeSeconds / 3600) * 1.5;
	const cents = Math.max(5, Math.ceil(raw * 100));
	return (cents / 100).toFixed(2);
}

export function cathedralApiBase(env: { readonly CATHEDRAL_API_BASE?: string }): string {
	return (env.CATHEDRAL_API_BASE ?? CATHEDRAL_DEFAULT_API_BASE).trim().replace(/\/+$/, "");
}

const resourcesSchema = type({
	"cpu?": "number | null",
	"memory_gib?": "number | null",
	"disk_gib?": "number | null",
}).onUndeclaredKey("ignore");

const sandboxSchema = type({
	id: CATHEDRAL_SANDBOX_ID,
	state: "string >= 1",
	"template?": "string | null",
	"hardware?": "string | null",
	"sealed?": "boolean | null",
	"resources?": resourcesSchema.or("null"),
	"labels?": type({ "[string]": "string" }).or("null"),
	"error?": "string | null",
	"error_code?": "string | null",
	"cleanup_state?": "string | null",
	"paused?": "boolean | null",
	"asleep?": "boolean | null",
}).onUndeclaredKey("ignore");
export type CathedralSandbox = typeof sandboxSchema.infer;

const listSchema = type({
	sandboxes: sandboxSchema.array(),
	has_more: "boolean",
}).onUndeclaredKey("ignore");

const execResultSchema = type({
	exit_code: "number.integer",
	stdout: "string",
	stderr: "string",
	"stdout_truncated?": "boolean | null",
	"stderr_truncated?": "boolean | null",
	"timed_out?": "boolean | null",
}).onUndeclaredKey("ignore");

const detailObjectSchema = type({
	"error?": "string",
	"code?": "string",
	"message?": "string",
	"retry_after_s?": "number",
}).onUndeclaredKey("ignore");

const errorEnvelopeSchema = type({
	"error?": "string",
	"code?": "string",
	"message?": "string",
	"retry_after_s?": "number",
	"detail?": type("string").or(detailObjectSchema).or("unknown"),
}).onUndeclaredKey("ignore");

/** A non-2xx answer from Cathedral, carrying structured error code and retry hint when present. */
export class CathedralError extends Error {
	constructor(
		readonly status: number,
		readonly code: string | undefined,
		message: string,
		readonly retryAfterS?: number,
	) {
		super(`Cathedral API ${status}${code ? ` ${code}` : ""}: ${message}`);
		this.name = "CathedralError";
	}
}

const statusOf = httpStatus(CathedralError, (error) => error.status);
const classifiers = httpClassifiers(statusOf);

/** Non-allocating 503 pool-admission refusals documented by Cathedral's OpenAPI spec. */
const NON_ALLOCATING_503_CODES = new Set([
	"sealed_capacity_unavailable",
	"sealed_pool_throttled",
	"sealed_pool_unavailable",
]);

const refused = (error: unknown) => {
	const base = classifiers.refused(error);
	if (base !== undefined) return base;
	if (
		error instanceof CathedralError &&
		error.status === 503 &&
		error.code !== undefined &&
		NON_ALLOCATING_503_CODES.has(error.code)
	) {
		return { retryable: true };
	}
	return undefined;
};

const transient = (error: unknown) =>
	statusOf(error) === undefined
		? error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError")
		: classifiers.transient(error);

/** Map Cathedral's sandbox state to the driver kit's provider-neutral phase. */
export function cathedralPhase({ state }: Pick<CathedralSandbox, "state">): Phase {
	switch (state) {
		case "running":
			return "ready";
		case "deleting":
			return "deleting";
		case "deleted":
			return "gone";
		case "failed":
			return "failed";
		default:
			return "pending";
	}
}

function recordOf(row: CathedralSandbox): VendorRecord<CathedralSandbox> {
	const rawMarker = row.labels?.[CATHEDRAL_MARKER_LABEL];
	const detail =
		row.error_code && row.error
			? `${row.error_code}: ${row.error}`
			: (row.error ?? row.error_code ?? undefined);
	return {
		id: row.id,
		phase: cathedralPhase(row),
		...(rawMarker !== undefined && isMintedMarker(rawMarker) && { marker: rawMarker }),
		...(detail !== undefined && { detail }),
		raw: row,
	};
}

function parseErrorInfo(parsed: unknown): {
	code?: string;
	message?: string;
	retryAfterS?: number;
} {
	const env = errorEnvelopeSchema(parsed);
	if (env instanceof type.errors) return {};
	const detailObj =
		env.detail !== null && typeof env.detail === "object"
			? detailObjectSchema(env.detail)
			: undefined;
	const detailRecord =
		detailObj !== undefined && !(detailObj instanceof type.errors) ? detailObj : undefined;
	return {
		code: detailRecord?.error ?? detailRecord?.code ?? env.error ?? env.code,
		message:
			detailRecord?.message ??
			(typeof env.detail === "string" ? env.detail : undefined) ??
			env.message,
		retryAfterS: detailRecord?.retry_after_s ?? env.retry_after_s,
	};
}

/** The adapter over one transport: production binds `globalThis.fetch`, tests a fake router. */
export function cathedralVendor(
	{ env, resolvedArtifact }: Pick<DriverContext<"cathedral">, "env" | "resolvedArtifact">,
	transport: typeof globalThis.fetch,
	delay: (ms: number, signal?: AbortSignal) => Promise<void> = abortableDelay,
): Vendor<CathedralSandbox, CathedralSandbox> {
	const baseUrl = cathedralApiBase(env);

	const attemptRequest = (
		method: string,
		path: string,
		{
			body,
			idempotencyKey,
			extraHeaders,
			signal,
			timeoutMs,
		}: {
			body?: unknown;
			idempotencyKey?: string;
			extraHeaders?: Readonly<Record<string, string>>;
			signal?: AbortSignal;
			timeoutMs: number;
		},
	): Promise<unknown> =>
		bounded(signal, timeoutMs, async (within) => {
			const response = await transport(`${baseUrl}${path}`, {
				method,
				headers: {
					Authorization: `Bearer ${env.CATHEDRAL_API_KEY}`,
					...(body !== undefined && { "Content-Type": "application/json" }),
					...(idempotencyKey !== undefined && { "Idempotency-Key": idempotencyKey }),
					...extraHeaders,
				},
				...(body !== undefined && { body: JSON.stringify(body) }),
				signal: within,
			});
			const text = await response.text();
			let parsed: unknown;
			try {
				parsed = text ? JSON.parse(text) : undefined;
			} catch {
				parsed = undefined;
			}
			if (response.ok) return parsed;
			const info = parseErrorInfo(parsed);
			const headerRetry = Number(response.headers.get("retry-after"));
			const retryAfterS =
				info.retryAfterS ??
				(Number.isFinite(headerRetry) && headerRetry > 0 ? headerRetry : undefined);
			throw new CathedralError(
				response.status,
				info.code,
				info.message ?? (text.slice(0, 200) || response.statusText),
				retryAfterS,
			);
		});

	const request = async (
		method: string,
		path: string,
		options: {
			body?: unknown;
			idempotencyKey?: string;
			extraHeaders?: Readonly<Record<string, string>>;
			signal?: AbortSignal;
			timeoutMs: number;
		},
	): Promise<unknown> => {
		for (let attempt = 1; ; attempt++) {
			try {
				return await attemptRequest(method, path, options);
			} catch (error) {
				if (
					!(error instanceof CathedralError) ||
					error.status !== 429 ||
					attempt >= RATE_LIMIT_ATTEMPTS
				) {
					throw error;
				}
				const waitS = error.retryAfterS ?? DEFAULT_RETRY_AFTER_S;
				await delay(waitS * 1000, options.signal);
			}
		}
	};

	const control = (
		method: string,
		path: string,
		signal: AbortSignal,
		options: { body?: unknown; idempotencyKey?: string } = {},
	) => request(method, path, { ...options, signal, timeoutMs: CONTROL_TIMEOUT_MS });

	const listPage = async (query: string, cursor: string | undefined, signal: AbortSignal) => {
		const offset = Number(cursor ?? "0");
		if (!Number.isInteger(offset) || offset < 0) {
			throw new Error(`invalid Cathedral listing cursor: ${cursor}`);
		}
		const page = listSchema.assert(
			await control("GET", `/v1/sandboxes?limit=${PAGE_LIMIT}&offset=${offset}${query}`, signal),
		);
		return {
			records: page.sandboxes.map(recordOf),
			...(page.has_more && {
				next: page.sandboxes.length > 0 ? String(offset + page.sandboxes.length) : "",
			}),
		};
	};

	return {
		control: {
			create: async ({ request: { spec }, marker }, { signal }) => {
				const size = sizeFor(spec);
				const lifetimeSeconds = Math.ceil(LEAK_EXPIRY_MS / 1000);
				const created = sandboxSchema.assert(
					await request("POST", "/v1/sandboxes", {
						signal,
						timeoutMs: CREATE_TIMEOUT_MS,
						idempotencyKey: marker,
						// RFC 7240: return 202 immediately once reserved so cold multi-GB toolchain pulls
						// settle through the kit's readiness polling loop instead of holding the POST open.
						extraHeaders: { Prefer: "respond-async" },
						body: {
							required_hardware: "amd_sev_snp",
							template: size.template,
							image: resolvedArtifact.ref,
							network: "internet",
							lifetime_seconds: lifetimeSeconds,
							max_spend_usd: maxSpendUsdFor(size.hourlyRateUsd, lifetimeSeconds),
							labels: {
								[CATHEDRAL_MARKER_LABEL]: marker,
								suite: SUITE_LABEL,
							},
							...(spec.diskGb !== undefined &&
								spec.diskGb > size.diskGb && {
									resources: {
										cpu: size.vcpus,
										memory_gib: size.memoryGb,
										disk_gib: MAX_DISK_GB,
									},
								}),
						},
					}),
				);
				return recordOf(created);
			},
			get: async (id, { signal }) =>
				recordOf(
					sandboxSchema.assert(
						await control("GET", `/v1/sandboxes/${encodeURIComponent(id)}`, signal),
					),
				),
			remove: async (id, { signal }) => {
				const deleted = sandboxSchema.assert(
					await control("DELETE", `/v1/sandboxes/${encodeURIComponent(id)}`, signal, {
						idempotencyKey: `delete-${id}`,
					}),
				);
				return cathedralPhase(deleted) === "gone" ? "removed" : "accepted";
			},
			page: (cursor, { signal }) => listPage("", cursor, signal),
			find: (marker, cursor, { signal }) =>
				listPage(
					`&label=${encodeURIComponent(`${CATHEDRAL_MARKER_LABEL}=${marker}`)}`,
					cursor,
					signal,
				),
			absent: classifiers.absent,
			refused,
			transient,
		},
		data: {
			attach: ({ raw }) => raw,
			prepare: async ({ record: { raw } }, { spec }) => {
				const want = sizeFor(spec);
				const cpu = raw.resources?.cpu;
				const mem = raw.resources?.memory_gib;
				if (
					cpu !== undefined &&
					cpu !== null &&
					mem !== undefined &&
					mem !== null &&
					(cpu < want.vcpus || mem < want.memoryGb)
				) {
					return {
						status: "unsupported",
						detail: `requested ${want.vcpus} vCPU / ${want.memoryGb} GiB but the sandbox reports ${cpu} vCPU / ${mem} GiB`,
					};
				}
				if (raw.hardware !== undefined && raw.hardware !== null && raw.hardware !== "amd_sev_snp") {
					return {
						status: "unsupported",
						detail: `requested amd_sev_snp hardware but the sandbox reports ${raw.hardware}`,
					};
				}
				return { status: "honored" };
			},
			exec: async (native, command, options) => {
				const result = execResultSchema.assert(
					await request("POST", `/v1/sandboxes/${encodeURIComponent(native.id)}/exec`, {
						body: {
							command: ["/bin/bash", "-lc", command],
							timeout_seconds: EXEC_TIMEOUT_SECONDS,
						},
						...(options?.signal && { signal: options.signal }),
						timeoutMs: EXEC_TIMEOUT_MS,
					}),
				);
				if (result.stdout_truncated || result.stderr_truncated) {
					throw new Error("Cathedral exec output was truncated");
				}
				return {
					...(!result.timed_out && { exitCode: result.exit_code }),
					stdout: result.stdout,
					stderr: result.stderr,
				};
			},
		},
	};
}
