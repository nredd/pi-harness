/**
 * Pi appends images outside the renderers, so an image-bearing member can never
 * stay inside a zero-row group. Both the historical planner and the live
 * registry keep the calls before it in their run and show the image or error alone.
 * A single call left on either side keeps its own row. The calls after it start
 * a new run, which one call heads alone until another joins it.
 */
export interface DetachPlan<T> {
	/** Members before the image; they stay in the original group. */
	prefix: readonly T[];
	/** The image-bearing member, which must render standalone. */
	image: T;
	/** Members after the image; they may start a new group. */
	rest: readonly T[];
}

/** Build a split plan around the detached member at `index`. */
export function buildDetachPlan<T>(members: readonly T[], index: number, image: T): DetachPlan<T> {
	return {
		prefix: members.slice(0, index),
		image,
		rest: members.slice(index + 1),
	};
}

/** Plan detaching the member at `index`, returning `undefined` if out of bounds. */
export function planImageDetach<T>(members: readonly T[], index: number): DetachPlan<T> | undefined {
	if (index < 0 || index >= members.length) return undefined;
	const image = members[index];
	if (!image) return undefined;
	return buildDetachPlan(members, index, image);
}
