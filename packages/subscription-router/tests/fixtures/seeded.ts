/** Fixed-seed randomness for properties and simulations: one sequence per seed, identical on Node and Bun. */

/** Mulberry32. Integer operations only, so no engine's floating point can change the sequence. */
export class Seeded {
	private state: number;

	constructor(seed: number) {
		this.state = seed;
	}

	/** Uniform in `[0, 1)`. */
	next(): number {
		this.state += 0x6d2b79f5;
		let value = this.state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	}

	/** Uniform integer in `[0, max)`. */
	integer(max: number): number {
		return Math.floor(this.next() * max);
	}

	/** True once in `n` draws on average. */
	oneIn(n: number): boolean {
		return this.integer(n) === 0;
	}

	choose<T>(values: readonly T[]): T {
		if (!values.length) throw new Error("empty generator domain");
		return values[this.integer(values.length)] as T;
	}
}
