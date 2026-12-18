import type { ExtensionContext, ExtensionUIContext, ExtensionUIDialogOptions } from "@earendil-works/pi-coding-agent";

/** OSC 7501 blocked-input category accepted by Pi UI dialogs and custom components. */
export type BlockedUiKind = NonNullable<ExtensionUIDialogOptions["blockedKind"]>;

/**
 * Wrap an `ExtensionUIContext` so `select`, `confirm`, `input`, and `custom` report OSC 7501
 * blocked status by default while preserving any explicit caller-supplied options.
 */
export function withBlockedUi(ui: ExtensionUIContext, kind: BlockedUiKind, message: string): ExtensionUIContext {
	const blocked = { kind, message };
	const select: ExtensionUIContext["select"] = (title, options, opts) =>
		ui.select(title, options, { blockedKind: kind, ...opts });
	const confirm: ExtensionUIContext["confirm"] = (title, body, opts) =>
		ui.confirm(title, body, { blockedKind: kind, ...opts });
	const input: ExtensionUIContext["input"] = (title, placeholder, opts) =>
		ui.input(title, placeholder, { blockedKind: kind, ...opts });
	const custom: ExtensionUIContext["custom"] = (factory, options) => ui.custom(factory, { blocked, ...options });
	return Object.create(ui, {
		select: { value: select, enumerable: true, configurable: true },
		confirm: { value: confirm, enumerable: true, configurable: true },
		input: { value: input, enumerable: true, configurable: true },
		custom: { value: custom, enumerable: true, configurable: true },
	}) as ExtensionUIContext;
}

/**
 * Return a shallow context view whose `ui` is wrapped with {@link withBlockedUi}.
 */
export function withBlockedUiContext(ctx: ExtensionContext, kind: BlockedUiKind, message: string): ExtensionContext {
	return Object.create(ctx, {
		ui: { value: withBlockedUi(ctx.ui, kind, message), enumerable: true, configurable: true },
	}) as ExtensionContext;
}
