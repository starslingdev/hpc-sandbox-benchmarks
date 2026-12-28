// kosa8's vendor adapter: translation only, over the documented kosa8 Cloud REST API
// (https://docs.kosa8.com). Readiness, cleanup confirmation, recovery, inventory and the disk proof
// live in the driver kit.

import type { CreateRequest, DriverContext } from "@sandbox-benchmarks/driver";
import type { Phase, Vendor, VendorRecord } from "@sandbox-benchmarks/driver/vendor";
import {
	bounded,
	httpClassifiers,
	httpStatus,
	isMintedMarker,
	LEAK_EXPIRY_MS,
} from "@sandbox-benchmarks/driver/vendor";
import { type } from "arktype";

export const API_BASE = "https://api.kosa8.com/v1/sandboxes";
/** The bound on one control request. */
export const CONTROL_TIMEOUT_MS = 30_000;
/**
 * A buffered exec is held to 90 s by the API, which then stops the command; the request is bounded
 * a little past that so the API's own answer arrives first.
 */
export const EXEC_TIMEOUT_MS = 120_000;
/** File reads and writes stream raw bytes; result collection can be several MB. */
export const FILE_TIMEOUT_MS = 120_000;
/** Groups the benchmark's sandboxes in the kosa8 dashboard; ownership is the name. */
const LABELS = { purpose: "sandbox-benchmarks" } as const;

export const KOSA8_SANDBOX_ID = type(/^sbx_[A-Za-z0-9_-]{1,64}$/);

/** The standard sizes kosa8 offers (vCPU x GiB); nothing in between exists. */
export const KOSA8_SIZES = ["2x4", "4x8", "8x16", "16x32"] as const;
export const MIN_DISK_GB = 8;

/** The size key for a request, or `undefined` when kosa8 offers no such pair. */
export function sizeKey(spec: Pick<CreateRequest["spec"], "vcpus" | "memoryGb">) {
	const key = `${spec.vcpus}x${spec.memoryGb}`;
	return (KOSA8_SIZES as readonly string[]).includes(key) ? key : undefined;
}

/** The module's `unsupported` hook: a pair kosa8 does not offer, or a disk it cannot size. */
export function unsupportedReason(spec: CreateRequest["spec"]): string | undefined {
	if (!sizeKey(spec))
		return `kosa8 offers only the sizes ${KOSA8_SIZES.join(", ")} (vCPU x GiB); requested ${spec.vcpus} vCPU / ${spec.memoryGb} GiB`;
	if (spec.diskGb !== undefined && (!Number.isInteger(spec.diskGb) || spec.diskGb < MIN_DISK_GB))
		return `kosa8 disks are a whole number of GB from ${MIN_DISK_GB}; requested ${spec.diskGb}`;
	return undefined;
}

const sandbox = type({
	id: KOSA8_SANDBOX_ID,
	state: "string",
	"name?": "string | null",
	"cpus?": "number",
	"mem_mb?": "number",
	"disk_gb?": "number | null",
	"image?": "string | null",
	"last_error?": "string | null",
}).onUndeclaredKey("ignore");
export type Kosa8Sandbox = typeof sandbox.infer;
const one = type({ sandbox }).onUndeclaredKey("ignore");
const many = type({
	sandboxes: sandbox.array(),
	"next_cursor?": "string | null",
}).onUndeclaredKey("ignore");
const execResult = type({
	"exit?": "number | null",
	"stdout?": "string",
	"stderr?": "string",
	"stdout_truncated?": "boolean",
	"stderr_truncated?": "boolean",
}).onUndeclaredKey("ignore");
const launched = type({
	exec: type({ id: "string", state: "string", "pid?": "number | null" }).onUndeclaredKey("ignore"),
}).onUndeclaredKey("ignore");
const errorBody = type({ "error?": "string", "message?": "string" }).onUndeclaredKey("ignore");

/** A non-2xx answer, carrying the API's `{error, message}` body. */
export class Kosa8Error extends Error {
	constructor(
		readonly status: number,
		readonly code: string | undefined,
		message: string,
	) {
		super(`kosa8 ${status}${code ? ` ${code}` : ""}: ${message}`);
		this.name = "Kosa8Error";
	}
}
const status = httpStatus(Kosa8Error, (error) => error.status);
const classifiers = httpClassifiers(status);
const codeOf = (error: unknown) => (error instanceof Kosa8Error ? error.code : undefined);

/**
 * A create refused before allocating. `no_capacity` (503) and `quota_exceeded` (429) say the hosts or
 * the account are full for now; any other 4xx but a conflict or timeout is the request's own fault.
 */
export function refused(error: unknown): { readonly retryable: boolean } | undefined {
	if (status(error) === 503 && codeOf(error) === "no_capacity") return { retryable: true };
	return classifiers.refused(error);
}

/**
 * `creating` until the host reports the VM running. A `sleeping` sandbox keeps its memory and disk
 * and any exec wakes it (the driver creates with idle sleep off), so it is ready, never stopped.
 */
export function kosa8Phase({ state }: Pick<Kosa8Sandbox, "state">): Phase {
	switch (state) {
		case "running":
		case "sleeping":
			return "ready";
		case "deleted":
			return "gone";
		case "error":
			return "failed";
		default:
			return "pending";
	}
}

function record(row: Kosa8Sandbox): VendorRecord<Kosa8Sandbox> {
	return {
		id: row.id,
		phase: kosa8Phase(row),
		...(row.name && isMintedMarker(row.name) && { marker: row.name }),
		...(row.last_error && { detail: row.last_error }),
		raw: row,
	};
}

/** The adapter over one transport: production binds `globalThis.fetch`, tests a fake router. */
export function kosa8Vendor(
	{ env, resolvedArtifact }: Pick<DriverContext<"kosa8">, "env" | "resolvedArtifact">,
	transport: typeof globalThis.fetch,
): Vendor<Kosa8Sandbox, Kosa8Sandbox> {
	const send = (
		method: string,
		path: string,
		{
			body,
			signal,
			timeoutMs,
			raw,
		}: { body?: unknown; signal?: AbortSignal; timeoutMs: number; raw?: string },
	): Promise<string> =>
		bounded(signal, timeoutMs, async (within) => {
			const response = await transport(`${API_BASE}${path}`, {
				method,
				headers: {
					Authorization: `Bearer ${env.KOSA8_API_KEY}`,
					...(body !== undefined && { "Content-Type": "application/json" }),
					...(raw !== undefined && { "Content-Type": "application/octet-stream" }),
				},
				...(body !== undefined && { body: JSON.stringify(body) }),
				...(raw !== undefined && { body: raw }),
				signal: within,
			});
			const text = await response.text();
			if (response.ok) return text;
			let parsed: unknown;
			try {
				parsed = text ? JSON.parse(text) : undefined;
			} catch {
				parsed = undefined;
			}
			const error = errorBody(parsed);
			const { error: code, message } = error instanceof type.errors ? {} : error;
			throw new Kosa8Error(
				response.status,
				code,
				message ?? (text.slice(0, 200) || response.statusText),
			);
		});
	const json = async (...args: Parameters<typeof send>): Promise<unknown> => {
		const text = await send(...args);
		return text ? JSON.parse(text) : undefined;
	};
	const control = (method: string, path: string, signal: AbortSignal, body?: unknown) =>
		json(method, path, { body, signal, timeoutMs: CONTROL_TIMEOUT_MS });
	const listPage = async (query: string, cursor: string | undefined, signal: AbortSignal) => {
		const params = new URLSearchParams(query);
		params.set("limit", "500");
		if (cursor !== undefined) params.set("cursor", cursor);
		const page = many.assert(await control("GET", `?${params}`, signal));
		return {
			records: page.sandboxes.map(record),
			...(page.next_cursor ? { next: page.next_cursor } : {}),
		};
	};
	const filePath = (id: string, path: string) => `/${id}/files?${new URLSearchParams({ path })}`;

	return {
		control: {
			// A sized create answers 202 `creating`; readiness is observed by GET.
			create: async ({ request: { spec }, marker }, { signal }) => {
				const size = sizeKey(spec);
				if (!size) throw new Error(unsupportedReason(spec));
				const created = one.assert(
					await control("POST", "", signal, {
						name: marker,
						image: resolvedArtifact.ref,
						size,
						...(spec.diskGb !== undefined && { disk_gb: spec.diskGb }),
						// Background steps run with no API traffic, so idle sleep is off; the
						// lifetime still expires an allocation every teardown missed.
						sleep_after_s: 0,
						ttl_s: LEAK_EXPIRY_MS / 1000,
						// The default egress is a registry allow-list; the suites need the open internet.
						egress: { internet: true },
						labels: LABELS,
					}),
				).sandbox;
				return { ...record(created), phase: kosa8Phase(created) };
			},
			get: async (id, { signal }) =>
				record(one.assert(await control("GET", `/${id}`, signal)).sandbox),
			// The API deletes synchronously; the kit confirms by reading on until the GET answers 404.
			remove: async (id, { signal }) => {
				await control("DELETE", `/${id}`, signal);
				return "accepted";
			},
			page: (cursor, { signal }) => listPage("", cursor, signal),
			// Every create is named by its marker, and the list filters by exact name.
			find: (marker, cursor, { signal }) => listPage(`name=${marker}`, cursor, signal),
			...classifiers,
			refused,
		},
		data: {
			attach: ({ raw }) => raw,
			// The control plane reports the allocated size and disk; the request maps to exactly one.
			prepare: async ({ record: { raw } }, { spec }) => {
				const cpus = spec.vcpus;
				const memMb = spec.memoryGb * 1024;
				if (raw.cpus !== cpus || raw.mem_mb !== memMb)
					return {
						status: "unsupported",
						detail: `requested ${cpus} vCPU / ${memMb} MiB but the sandbox reports ${raw.cpus} / ${raw.mem_mb} MiB`,
					};
				if (spec.diskGb !== undefined && raw.disk_gb !== spec.diskGb)
					return {
						status: "unsupported",
						detail: `requested a ${spec.diskGb} GB disk but the sandbox reports ${raw.disk_gb}`,
					};
				return { status: "honored" };
			},
			exec: async (native, command, options) => {
				const result = execResult.assert(
					await json("POST", `/${native.id}/exec`, {
						body: { cmd: ["/bin/bash", "-c", command] },
						...(options?.signal && { signal: options.signal }),
						timeoutMs: EXEC_TIMEOUT_MS,
					}),
				);
				// The vendor port has no truncation field, so partial output must not pass as success.
				if (result.stdout_truncated || result.stderr_truncated)
					throw new Error(
						"kosa8 exec output exceeded its buffered limit (the first and last 1 MiB of each stream) and was cut",
					);
				return {
					...(typeof result.exit === "number" && { exitCode: result.exit }),
					stdout: result.stdout ?? "",
					stderr: result.stderr ?? "",
				};
			},
			// Accepted once the API reports the process started; the harness observes completion via
			// its done-file.
			launch: async (native, command, options) => {
				const { exec } = launched.assert(
					await json("POST", `/${native.id}/exec`, {
						body: { cmd: ["/bin/bash", "-c", command], background: true },
						...(options?.signal && { signal: options.signal }),
						timeoutMs: CONTROL_TIMEOUT_MS,
					}),
				);
				if (exec.state !== "running" && exec.state !== "exited")
					throw new Error(`kosa8 background exec ${exec.id} reported state ${exec.state}`);
			},
			files: {
				read: (native, path) =>
					send("GET", filePath(native.id, path), { timeoutMs: FILE_TIMEOUT_MS }),
				write: async (native, path, text) => {
					await send("PUT", filePath(native.id, path), { raw: text, timeoutMs: FILE_TIMEOUT_MS });
				},
			},
		},
	};
}
