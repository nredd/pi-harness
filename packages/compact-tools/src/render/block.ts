/**
 * What a run and a row of its own share to draw a block-row tool. A tool that throws leaves its
 * run for good, and Pi draws its row with its own fallback: a run draws its members while it
 * renders, where no `try` of Pi's stands.
 */
import type { Component } from "@earendil-works/pi-tui";
import { detachFrom, type GroupMember } from "../grouping.ts";
import type { RowState } from "../state.ts";
import { lendLast } from "../transcript.ts";
import { onePass } from "./guard.ts";

/** The two things a tool draws on its row. */
export type BlockPart = "call" | "result";

/** Take a call whose tool threw out of its run, which schedules the repaint of every row in it. */
export function leaveRun(member: GroupMember | undefined, state: RowState, error: unknown): void {
	state.threw ??= { cause: error };
	if (member) detachFrom(member);
}

/**
 * Call a tool's renderer with the component it returned for this part before, as Pi does on a row
 * of the tool's own. The context's `lastComponent` is ours: a card or an empty row. A tool with no
 * component yet must not read this live draw as an `/export` one, hence `blockMember`.
 */
export function drawOwn<C extends { lastComponent?: Component | undefined }>(
	state: RowState,
	part: BlockPart,
	context: C,
	render: (context: C) => Component,
): Component {
	const last = state[`${part}Base`];
	// Kept only when the renderer returns, so that one that throws starts over, as in Pi.
	state[`${part}Base`] = undefined;
	const component = lendLast({ ...context, blockMember: true, lastComponent: last }, render);
	state[`${part}Base`] = component;
	return component;
}

/** The rows of one of a tool's components. One that throws is marked, so that Pi draws that part. */
export function renderOwn(state: RowState, part: BlockPart, component: Component, width: number): readonly string[] {
	try {
		return component.render(width);
	} catch (error) {
		state[`${part}Broken`] = { cause: error };
		throw error;
	}
}

/**
 * Pass `invalidate` on to the components a run draws for a member, which are no children of its
 * row. The member's own row calls this whenever Pi invalidates it, as it would its children. The
 * head must not call it for the others: a component that asks for a repaint here would never settle.
 */
export function invalidateOwn(member: GroupMember): void {
	const { state } = member;
	onePass(state, () => {
		for (const part of ["call", "result"] as const) {
			try {
				state[`${part}Base`]?.invalidate?.();
			} catch (error) {
				state[`${part}Broken`] = { cause: error };
				leaveRun(member, state, error);
			}
		}
	});
}
