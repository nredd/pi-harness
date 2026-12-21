/** Suppress positive native timers during fake-clock scenarios while preserving zero-delay turns. */

let nextId = -1;

/** Node and Bun's Timeout surface, with no native resource and no way to arm one. */
class InertTimer {
	readonly id = nextId--;
	private referenced = true;

	ref(): this {
		this.referenced = true;
		return this;
	}

	unref(): this {
		this.referenced = false;
		return this;
	}

	hasRef(): boolean {
		return this.referenced;
	}

	refresh(): this {
		return this;
	}

	close(): this {
		this.unref();
		return this;
	}

	[Symbol.toPrimitive](): number {
		return this.id;
	}

	[Symbol.dispose](): void {
		this.close();
	}
}

/** Suppress real deadlines during fake-clock scenarios. Stock Pi still needs zero-delay retry turns. */
export function freezeNativeTimers(): () => void {
	const { setTimeout, setInterval } = globalThis;
	globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) =>
		Number(args[1]) > 0 ? new InertTimer() : setTimeout(...args)) as typeof setTimeout;
	globalThis.setInterval = ((...args: Parameters<typeof setInterval>) =>
		Number(args[1]) > 0 ? new InertTimer() : setInterval(...args)) as typeof setInterval;
	return () => Object.assign(globalThis, { setTimeout, setInterval });
}
