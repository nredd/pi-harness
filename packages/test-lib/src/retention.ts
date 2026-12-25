/** Show that a tool row lets go of what it drew before, by collecting garbage and counting what is left. */
import v8 from "node:v8";
import vm from "node:vm";

/** Where `Bun` is, if it's there. */
export interface GcHost {
	Bun?: { gc(sync: boolean): void };
}

/** Force a full collection with Bun's call, or with Node's own `gc`, which a new context has after this flag. */
export function collector({ Bun: bun }: GcHost): () => void {
	v8.setFlagsFromString("--expose-gc");
	return bun ? () => bun.gc(true) : (vm.runInNewContext("globalThis.gc") as () => void);
}

/** How many distinct targets of `refs` are still reachable after a full collection, on Node and on Bun. */
export async function reachable(refs: readonly WeakRef<object>[]): Promise<number> {
	const gc = collector(globalThis as GcHost);
	// A `WeakRef` keeps its target for the job that made or read it.
	for (let pass = 0; pass < 3; pass++) {
		await new Promise((resolve) => setImmediate(resolve));
		gc();
	}
	return new Set(refs.map((ref) => ref.deref()).filter((target) => target !== undefined)).size;
}

/** Draw this often before counting. What an engine leaves behind doesn't grow with it, a leak does. */
export const DRAWS = 200;

/** How many may be left although nothing holds them. Bun also keeps what its stack happens to point at, 7 at worst so far. */
export const STRAYS = 12;

/** What a tool drew for one part of its row, and whether each draw was handed what the one before returned. */
export interface DrawRecord {
	drawn: WeakRef<object>[];
	handed: boolean[];
}

/** Record what `renderer`, a tool's `renderCall` or `renderResult`, returns and gets as `lastComponent`. */
export function recordDraws<A extends unknown[], R extends object>(
	renderer: (...args: A) => R,
): { record: DrawRecord; renderer: (...args: A) => R } {
	const record: DrawRecord = { drawn: [], handed: [] };
	return {
		record,
		renderer(...args) {
			const { lastComponent } = args.at(-1) as { lastComponent?: object };
			record.handed.push(lastComponent === record.drawn.at(-1)?.deref());
			const component = renderer(...args);
			record.drawn.push(new WeakRef(component));
			return component;
		},
	};
}
