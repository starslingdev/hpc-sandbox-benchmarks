// ChronoVM's vendor adapter over the documented `/edge/v1` REST API: translation only. Readiness,
// cleanup confirmation, recovery, inventory and the disk proof live in the driver kit. ChronoVM
// publishes no client library, so the adapter talks `fetch` directly (DigitalOcean precedent).

import type { DriverContext, ExecOptions } from "@sandbox-benchmarks/driver";
import type { Phase, Vendor, VendorRecord } from "@sandbox-benchmarks/driver/vendor";
import {
	bounded,
	httpClassifiers,
	httpStatus,
	markerSpelling,
} from "@sandbox-benchmarks/driver/vendor";
import { type } from "arktype";

/** The API root. Overridable for a self-hosted gateway or a test router. */
export const CHRONOVM_API = "https://chronovm.com";
/** The resource shape the target lands on: 4 vCPU, 8 GiB, 40 GiB sparse root. */
export const CHRONOVM_TEMPLATE = "smp-4vcpu";
/**
 * Exec documents a 600 s ceiling (`timeout_secs`); a create blocks on a cold OCI pull of the
 * multi-GB toolchain image, well past the SDK default's 120 s.
 */
export const CREATE_TIMEOUT_MS = 15 * 60_000;
/** The bound on one control request; the kit's own control timeout also bounds reads. */
export const CONTROL_TIMEOUT_MS = 30_000;
/** The bound on one synchronous exec, matching the module's `syncCapMs`. */
export const EXEC_TIMEOUT_MS = 60_000;

export const CHRONOVM_NAME = markerSpelling("sandbox-benchmarks-");
export const CHRONOVM_SANDBOX_ID = type(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);

/** One sandbox row of `GET /edge/v1/sandboxes`, parsed with arktype. */
const sandboxRow = type({
	"sandbox_id?": "string",
	"vm_id?": "string",
	"vm_name?": "string",
	"name?": "string",
	status: "string",
	"template?": "string",
	"vcpus?": "number",
	"mem_mib?": "number",
	"created_at?": "string",
}).onUndeclaredKey("ignore");
type SandboxRow = typeof sandboxRow.infer;

const createResponse = type({
	"vm_id?": "string",
	"sandbox_id?": "string",
	"vm_name?": "string",
}).onUndeclaredKey("ignore");

const listing = type({
	"sandboxes?": sandboxRow.array().or("null"),
}).onUndeclaredKey("ignore");

const execResponse = type({
	daemon: type({
		"exit_code?": "number",
		"ok?": "boolean",
		"clean_stdout?": "string",
		stdout: "string",
		stderr: "string",
	}).onUndeclaredKey("ignore"),
}).onUndeclaredKey("ignore");

const errorBody = type({
	"error?": "string",
	"message?": "string",
	"code?": "string",
}).onUndeclaredKey("ignore");

/** A non-2xx answer from the edge API, carrying its status for the kit's classifiers. */
class ChronoVmError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(`ChronoVM ${status}: ${message}`);
		this.name = "ChronoVmError";
	}
}
const status = httpStatus(ChronoVmError, (error) => error.status);
const classifiers = httpClassifiers(status);

/**
 * Map ChronoVM's per-sandbox status onto the kit's `Phase`. `sleeping` holds the allocation but
 * stops compute (idle billing is $0/hr), so it is `stopped`, never `ready`; the kit tears an owned
 * one down and does not count it as inventory capacity.
 */
export function chronovmPhase(row: Pick<SandboxRow, "status">): Phase {
	switch (row.status) {
		case "running":
		case "booting":
		case "provisioning":
		case "starting":
			return row.status === "running" ? "ready" : "pending";
		case "stopping":
			return "deleting";
		case "stopped":
		case "sleeping":
		case "deleted":
		case "terminated":
			return "gone";
		case "failed":
		case "error":
			return "failed";
		default:
			return "pending";
	}
}

/** A sleeping sandbox holds its allocation but computes nothing, exactly like a stopped one. */
export function chronovmStopped(row: Pick<SandboxRow, "status">): boolean {
	return row.status === "sleeping" || row.status === "stopped";
}

function sandboxId(row: SandboxRow): string {
	const id = row.sandbox_id ?? row.vm_id;
	if (id === undefined) throw new ChronoVmError(200, "a sandbox row carries no id");
	return id;
}

/** The row's ownership marker, when it carries one under the create's name spelling. */
function rowMarker(row: SandboxRow): string | undefined {
	const name = row.vm_name ?? row.name;
	return name === undefined ? undefined : CHRONOVM_NAME.fromVendor(name);
}

function record(row: SandboxRow): VendorRecord<SandboxRow> {
	const marker = rowMarker(row);
	return {
		id: sandboxId(row),
		phase: chronovmPhase(row),
		...(marker !== undefined && { marker }),
		...(chronovmStopped(row) && { stopped: true }),
		raw: row,
	};
}

/**
 * The adapter over one transport: production binds `globalThis.fetch` against chronovm.com, tests
 * bind a fake router. `CHRONOVM_NAME` spells the marker into the sandbox's `vm_name`, which the
 * listing echoes back, so recovery and inventory scan by name.
 */
export function chronovmVendor(
	{ env, resolvedArtifact }: Pick<DriverContext<"chronovm">, "env" | "resolvedArtifact">,
	transport: typeof globalThis.fetch,
	api = CHRONOVM_API,
): Vendor<SandboxRow, SandboxRow> {
	const request = async (
		method: string,
		path: string,
		options: {
			body?: unknown;
			signal?: AbortSignal;
			timeoutMs: number;
			binary?: boolean;
			raw?: boolean;
		},
	): Promise<unknown> =>
		bounded(options.signal, options.timeoutMs, async (within) => {
			const response = await transport(`${api}${path}`, {
				method,
				headers: {
					Authorization: `Bearer ${env.CHRONOVM_API_KEY}`,
					...(options.body !== undefined && !options.binary
						? { "Content-Type": "application/json" }
						: {}),
					...(options.binary ? { "Content-Type": "application/octet-stream" } : {}),
				},
				...(options.body !== undefined
					? {
							body:
								options.binary || typeof options.body === "string"
									? (options.body as string)
									: JSON.stringify(options.body),
						}
					: {}),
				signal: within,
			});
			if (options.raw) return response;
			const text = await response.text();
			let parsed: unknown;
			try {
				parsed = text ? JSON.parse(text) : undefined;
			} catch {
				parsed = undefined;
			}
			if (response.ok) return parsed;
			const error = errorBody(parsed);
			const detail =
				error instanceof type.errors
					? text.slice(0, 200) || response.statusText
					: (error.error ?? error.message ?? error.code ?? text.slice(0, 200));
			throw new ChronoVmError(response.status, detail || response.statusText);
		});

	const listSandboxes = async (signal: AbortSignal): Promise<SandboxRow[]> => {
		const parsed = listing.assert(
			await request("GET", "/edge/v1/sandboxes", { signal, timeoutMs: CONTROL_TIMEOUT_MS }),
		);
		return parsed.sandboxes ?? [];
	};

	return {
		control: {
			// The create blocks until the microVM reports running; a cold OCI pull needs the long bound.
			create: async ({ request: createRequest, marker }, { signal }) => {
				const { spec } = createRequest;
				const created = createResponse.assert(
					await request("POST", "/edge/v1/sandboxes", {
						body: {
							template: CHRONOVM_TEMPLATE,
							vcpus: spec.vcpus,
							mem_mib: spec.memoryGb * 1024,
							oci_image: resolvedArtifact.kind === "image" ? resolvedArtifact.ref : undefined,
							name: CHRONOVM_NAME.toVendor(marker),
						},
						signal,
						timeoutMs: CREATE_TIMEOUT_MS,
					}),
				);
				const id = created.vm_id ?? created.sandbox_id;
				if (id === undefined) throw new ChronoVmError(200, "a create response carries no id");
				// The 201 proves allocation, not readiness; the kit polls `get` for `running`.
				return {
					id,
					phase: "pending",
					marker,
					raw: {
						sandbox_id: id,
						vm_name: CHRONOVM_NAME.toVendor(marker),
						status: "booting",
						template: CHRONOVM_TEMPLATE,
						vcpus: spec.vcpus,
						mem_mib: spec.memoryGb * 1024,
					},
				};
			},
			// The API has no per-sandbox GET: the listing is the read, `null` on absence.
			get: async (id, { signal }) => {
				const rows = await listSandboxes(signal);
				const found = rows.find((candidate) => sandboxId(candidate) === id);
				return found === undefined ? null : record(found);
			},
			// `stop` is ChronoVM's removal; the kit reads on until `get` answers absent.
			remove: async (id, { signal }) => {
				await request("POST", `/edge/v1/sandboxes/${encodeURIComponent(id)}/stop`, {
					body: {},
					signal,
					timeoutMs: CONTROL_TIMEOUT_MS,
				});
				return "accepted";
			},
			page: async (_cursor, { signal }) => ({
				records: (await listSandboxes(signal)).map(record),
			}),
			// An ambiguous create is found by the name the create spelled its marker under.
			find: async (marker, _cursor, { signal }) => {
				const name = CHRONOVM_NAME.toVendor(marker);
				const rows = (await listSandboxes(signal)).filter(
					(row) => (row.vm_name ?? row.name) === name,
				);
				return { records: rows.map(record) };
			},
			...classifiers,
		},
		data: {
			attach: ({ raw }) => raw,
			// The listing reports the allocated shape; `prepare` proves the request landed.
			prepare: async ({ record: { raw } }, { spec }) =>
				raw.vcpus === spec.vcpus && raw.mem_mib === spec.memoryGb * 1024
					? { status: "honored" }
					: {
							status: "unsupported",
							detail: `requested ${spec.vcpus} vCPU / ${spec.memoryGb} GiB but the sandbox reports ${raw.vcpus ?? "?"} vCPU / ${
								raw.mem_mib === undefined ? "?" : raw.mem_mib / 1024
							} GiB`,
						},
			exec: async (native, command, options?: ExecOptions) => {
				// The runtime's per-command ceiling is 600 s; the harness owns step deadlines.
				const timeoutSecs = Math.max(1, Math.ceil(EXEC_TIMEOUT_MS / 1000));
				const parsed = execResponse.assert(
					await request(
						"POST",
						`/edge/v1/sandboxes/${encodeURIComponent(sandboxId(native))}/exec`,
						{
							body: { cmd: command, timeout_secs: timeoutSecs },
							...(options?.signal && { signal: options.signal }),
							timeoutMs: EXEC_TIMEOUT_MS + 5_000,
						},
					),
				);
				const { daemon } = parsed;
				return {
					...(daemon.exit_code !== undefined && { exitCode: daemon.exit_code }),
					stdout: daemon.clean_stdout ?? daemon.stdout ?? "",
					stderr: daemon.stderr ?? "",
				};
			},
			// Accepted once the runtime returns; the harness observes completion via its done-file.
			launch: async (native, command) => {
				await request("POST", `/edge/v1/sandboxes/${encodeURIComponent(sandboxId(native))}/exec`, {
					body: {
						cmd: `nohup sh -c '${command.replaceAll("'", "'\\''")}' >/dev/null 2>&1 </dev/null &`,
						timeout_secs: 15,
					},
					timeoutMs: CONTROL_TIMEOUT_MS,
				});
			},
			// The native streaming file API is trustworthy: declare it so the conformance suite
			// scores an honest filesystem instead of the exec fallback.
			files: {
				read: async (native, path) => {
					const response = (await request(
						"GET",
						`/edge/v1/sandboxes/${encodeURIComponent(sandboxId(native))}/files?path=${encodeURIComponent(path)}`,
						{ timeoutMs: CONTROL_TIMEOUT_MS, raw: true },
					)) as Response;
					if (!response.ok)
						throw new ChronoVmError(response.status, `file read failed for ${path}`);
					return response.text();
				},
				write: async (native, path, text) => {
					await request(
						"PUT",
						`/edge/v1/sandboxes/${encodeURIComponent(sandboxId(native))}/files?path=${encodeURIComponent(path)}`,
						{ body: text, binary: true, timeoutMs: CONTROL_TIMEOUT_MS },
					);
				},
				exists: async (native, path) => {
					const response = (await request(
						"GET",
						`/edge/v1/sandboxes/${encodeURIComponent(sandboxId(native))}/files?path=${encodeURIComponent(path)}`,
						{ timeoutMs: CONTROL_TIMEOUT_MS, raw: true },
					)) as Response;
					return response.ok;
				},
			},
		},
	};
}
