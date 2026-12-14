/**
 * Reject a display unless it is the selected private Xvfb display and differs from the inherited display.
 * Xvfb must also confirm the selected number over its displayfd before this guard permits any input.
 * @param {string} display Display published by the fixture's Xvfb process.
 * @param {string} ownedDisplay Display selected for the fixture.
 * @param {string | undefined} inheritedDisplay Display inherited from the caller.
 * @returns {void} Completion of the safety check.
 * @throws {Error} If the display is inherited or is not the selected private display.
 */
export function guardDisplay(display, ownedDisplay, inheritedDisplay) {
	const inheritedNumber = /(?:^|:|\/X)(\d+)(?:\.\d+)?$/.exec(inheritedDisplay ?? "")?.[1];
	if (inheritedNumber !== undefined && Number(inheritedNumber) === Number(display.slice(1))) {
		throw new Error("Refusing inherited display.");
	}
	if (display !== ownedDisplay || !/^:[1-9]\d*$/.test(display)) {
		throw new Error("Display is not the owned Xvfb display.");
	}
}
