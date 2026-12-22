// Hand-built outline nodes for pure-module tests (no helper process).

/** @typedef {import("../../src/outline.ts").OutlineNode} OutlineNode */
/** @typedef {import("../../src/outline.ts").Outline} Outline */

/**
 * A minimal `OutlineNode`; children get their `parent` link.
 * @param {string} ref Node ref.
 * @param {Partial<OutlineNode>} [over] Field overrides.
 * @returns {OutlineNode} The node.
 * @throws {never} Fixed construction cannot fail.
 */
export const outlineNode = (ref, over = {}) => {
	/** @type {OutlineNode} */
	const out = {
		ref,
		role: "AXGroup",
		subrole: "",
		identifier: "",
		title: "",
		description: "",
		value: "",
		actions: [],
		canPress: false,
		canFocus: false,
		canSetValue: false,
		canScroll: false,
		canIncrement: false,
		canDecrement: false,
		isTextInput: false,
		focused: false,
		offscreen: false,
		pictureOnly: false,
		truncated: false,
		text: [],
		children: [],
		...over,
	};
	for (const child of out.children) child.parent = out;
	return out;
};

/**
 * An `Outline` whose `nodes` are the breadth-first walk of `root` plus any `extra` detached nodes.
 * @param {OutlineNode} root Root node.
 * @param {{ lookId?: string; extra?: OutlineNode[] }} [options] Look id and detached nodes.
 * @returns {Outline} The outline.
 * @throws {never} Fixed construction cannot fail.
 */
export const outlineOf = (root, { lookId = "look1", extra = [] } = {}) => {
	/** @type {OutlineNode[]} */
	const nodes = [];
	const queue = [root];
	for (let next = queue.shift(); next; next = queue.shift()) {
		nodes.push(next);
		queue.push(...next.children);
	}
	nodes.push(...extra);
	return {
		lookId,
		root,
		nodes,
		refToWireRef: new Map(nodes.flatMap((n) => (n.wireRef ? [[n.ref, n.wireRef]] : []))),
		wireRefToRef: new Map(nodes.flatMap((n) => (n.wireRef ? [[n.wireRef, n.ref]] : []))),
	};
};
