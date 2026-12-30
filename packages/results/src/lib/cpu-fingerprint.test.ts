import { describe, expect, it } from "bun:test";
import { resolveCpuMicroarch } from "./cpu-fingerprint.ts";

describe("resolveCpuMicroarch", () => {
	it("resolves standard EPYC SKUs by their model number (the final digit is the generation)", () => {
		// OURS fixtures (pts_stream/pts_hardlink) run on a bare-metal 9275F — a 9xx5 = Zen 5 (Turin).
		expect(resolveCpuMicroarch("AMD EPYC 9275F 24-Core")).toEqual({
			name: "Zen 5 (Turin)",
			year: 2024,
		});
		// 9xx4 = Genoa (Zen 4), 7xx3 = Milan (Zen 3), 7xx2 = Rome (Zen 2).
		expect(resolveCpuMicroarch("AMD EPYC 9654 96-Core Processor")?.name).toBe("Zen 4 (Genoa)");
		expect(resolveCpuMicroarch("AMD EPYC 7763 64-Core Processor")?.name).toBe("Zen 3 (Milan)");
		// High-frequency (7Fx2) and dense (7Hx2) Rome parts carry a letter in the second position but
		// still follow the series/final-digit rule — 7xx2 = Rome (Zen 2).
		expect(resolveCpuMicroarch("AMD EPYC 7F32 8-Core Processor")?.name).toBe("Zen 2 (Rome)");
		expect(resolveCpuMicroarch("AMD EPYC 7F72 24-Core Processor")?.name).toBe("Zen 2 (Rome)");
		expect(resolveCpuMicroarch("AMD EPYC 7H12 64-Core Processor")?.name).toBe("Zen 2 (Rome)");
	});

	it("resolves the cloud-masked AWS/Azure EPYC SKUs that carry a letter mid-model", () => {
		// AWS masks the series digit ("9R14"/"9R45"); the static SKU table still nails the microarch.
		expect(resolveCpuMicroarch("AMD EPYC 9R14")?.name).toBe("Zen 4 (Genoa)");
		expect(resolveCpuMicroarch("AMD EPYC 9R45")?.name).toBe("Zen 5 (Turin)");
		expect(resolveCpuMicroarch("AMD EPYC 7R13")?.name).toBe("Zen 3 (Milan)");
		// 7R32 is the AWS custom Rome (Zen 2) part (c5a/m5a/g4ad); the letter defeats the final-digit
		// heuristic, and it must not be confused with the Milan 7R13 above.
		expect(resolveCpuMicroarch("AMD EPYC 7R32")?.name).toBe("Zen 2 (Rome)");
		// Azure: 7V12 = Rome, 7V73X = Milan-X.
		expect(resolveCpuMicroarch("AMD EPYC 7V12 64-Core Processor")?.name).toBe("Zen 2 (Rome)");
		expect(resolveCpuMicroarch("AMD EPYC 7V73X 64-Core Processor")?.name).toBe("Zen 3 (Milan-X)");
	});

	it("resolves the Intel Xeon SKUs seen across runner composites", () => {
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Platinum 8358 CPU @ 2.60GHz")?.name).toBe(
			"Ice Lake-SP",
		);
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Platinum 8370C CPU @ 2.80GHz")?.name).toBe(
			"Ice Lake-SP",
		);
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Platinum 8375C")?.name).toBe("Ice Lake-SP");
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Platinum 8488C")?.name).toBe("Sapphire Rapids");
	});

	it("keeps the launch year of the Intel Xeon SKUs known before the generation-digit rule", () => {
		const ice = { name: "Ice Lake-SP", year: 2021 };
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Platinum 8358 CPU @ 2.60GHz")).toEqual(ice);
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Platinum 8370C CPU @ 2.80GHz")).toEqual(ice);
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Platinum 8375C")).toEqual(ice);
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Platinum 8488C")).toEqual({
			name: "Sapphire Rapids",
			year: 2023,
		});
	});

	it("reads the Xeon Scalable generation from the model number's second digit", () => {
		// Exact spellings from data/dataset/runs; the Gold ones are upper-cased by the provider.
		expect(resolveCpuMicroarch("INTEL(R) XEON(R) GOLD 6526Y")).toEqual({
			name: "Emerald Rapids",
			year: 2023,
		});
		expect(resolveCpuMicroarch("INTEL(R) XEON(R) GOLD 6542Y")?.name).toBe("Emerald Rapids");
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Platinum 8259CL CPU @ 2.50GHz")).toEqual({
			name: "Cascade Lake-SP",
			year: 2019,
		});
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Platinum 8175M CPU @ 2.50GHz")).toEqual({
			name: "Skylake-SP",
			year: 2017,
		});
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Platinum 8275CL CPU @ 3.00GHz")?.name).toBe(
			"Cascade Lake-SP",
		);
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Silver 4314 CPU @ 2.40GHz")?.name).toBe(
			"Ice Lake-SP",
		);
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Bronze 3106 CPU @ 1.70GHz")?.name).toBe(
			"Skylake-SP",
		);
	});

	it("resolves a third-generation Xeon Scalable number with an H suffix to Cooper Lake", () => {
		const cooper = { name: "Cooper Lake", year: 2020 };
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Platinum 8380H CPU @ 2.90GHz")).toEqual(cooper);
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Platinum 8376HL CPU @ 2.60GHz")).toEqual(cooper);
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Platinum 8321HC CPU @ 1.40GHz")).toEqual(cooper);
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Gold 5318H CPU @ 2.50GHz")).toEqual(cooper);
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Platinum 8380 CPU @ 2.30GHz")).toEqual({
			name: "Ice Lake-SP",
			year: 2021,
		});
	});

	it("leaves a Xeon brand without a Scalable tier and number unresolved", () => {
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Processor @ 2.60GHz")).toBeUndefined();
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) CPU E5-2687W v4 @ 3.00GHz")).toBeUndefined();
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) E-2386G CPU @ 3.50GHz")).toBeUndefined();
	});

	it("looks up the family/model table when ISA hints disclose them", () => {
		expect(resolveCpuMicroarch("AMD EPYC", { family: 26, model: 2 })).toEqual({
			name: "Zen 5 (Turin)",
			year: 2024,
		});
		expect(resolveCpuMicroarch("Intel(R) Xeon(R) Processor", { family: 6, model: 143 })?.name).toBe(
			"Sapphire Rapids",
		);
	});

	it("infers an AMD microarch from the AVX-512 fingerprint when the SKU is masked", () => {
		// Family 0x1A (26) + VP2INTERSECT is Zen 5-only on AMD (hypervisors expose a bare 'AMD EPYC').
		expect(
			resolveCpuMicroarch("AMD EPYC", { family: 26, hasAvx512Vp2intersect: true }),
		).toMatchObject({ name: "Zen 5 (Turin, SKU masked)", inferredFrom: "ISA fingerprint" });
		// Family 0x19 (25): AVX-512 present but no VP2INTERSECT → Zen 4; absent → Zen 3.
		expect(resolveCpuMicroarch("AMD EPYC", { family: 25, hasAvx512f: true })?.name).toBe(
			"Zen 4 (Genoa/Bergamo, SKU masked)",
		);
		expect(resolveCpuMicroarch("AMD EPYC", { family: 25, hasAvx512f: false })?.name).toBe(
			"Zen 3 (Milan, SKU masked)",
		);
	});

	it("returns undefined for an unrecognized model (caller leaves cpuMicroarch unset)", () => {
		expect(resolveCpuMicroarch("Apple M2")).toBeUndefined();
		expect(resolveCpuMicroarch("")).toBeUndefined();
		expect(resolveCpuMicroarch("AMD EPYC")).toBeUndefined();
	});
});
