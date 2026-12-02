/**
 * Table-driven, parser-backed tests for the symbol-based binding rule of the vacuous `toMatchObject` guard
 * (#1356). Every row is a real source parsed and bound by `tsgo`: `outer` is a `const` holding a bare regex that
 * the matcher reaches, and the row says whether the checker's symbol resolution still lets the guard follow it.
 * The rows cover every gap the hand-rolled scope analysis left (dotted namespaces, exported constants, shadowing
 * by destructured names, catch bindings and loop headers, angle-bracket assertions, computed method keys, dotted
 * declarations) plus the #1408 region forms, and the conservative bail-outs.
 */
import { expect, test } from "vitest";
import { scan, scanAll } from "./matcher-fixture.ts";

/**
 * A row: the source, and whether the regex must still be found (`followed`). `@@veto|control@@` marks the one
 * piece of source that decides the row: the row runs with `veto`, and a row that expects no finding must also
 * find the regex with `control` in its place, which proves it is not vacuous (the use really resolves).
 */
type Row = [label: string, source: string, followed: boolean, name?: string];

/** The matcher use of `expected`, appended at file level or inside the scope a row builds. */
const USE = "expect(x).toMatchObject({ m: expected });";

/** `source` with every `@@veto|control@@` marker replaced by its `veto` or `control` half. */
function variant(source: string, half: 0 | 1): string {
	return source.replace(/@@(.*?)\|(.*?)@@/gs, (_marker, veto: string, control: string) =>
		half === 0 ? veto : control,
	);
}

const GAPS: Row[] = [
	// Dotted namespaces N.M are members of N.
	[
		"dotted namespace reaches a nested merged block",
		`namespace N.M { export const expected = /x/; } namespace N { export namespace M { ${USE} } }`,
		true,
	],
	[
		"dotted namespace member written through the dotted path",
		`namespace N.M { export const expected = /x/; } @@N.M.expected.m = 1;|@@ namespace N { export namespace M { ${USE} } }`,
		false,
	],
	[
		"dotted namespace member written from a nested merged block",
		`namespace N.M { export const expected = /x/; } namespace N { export namespace M { @@expected.m = 1;|@@ ${USE} } }`,
		false,
	],
	[
		"dotted namespace sees the enclosing namespace's exported const",
		`namespace N { export const expected = /x/; } namespace N.M { ${USE} }`,
		true,
	],
	[
		"enclosing namespace export written from a dotted block",
		`namespace N { export const expected = /x/; } namespace N.M { @@expected.m = 1;|@@ ${USE} }`,
		false,
	],
	[
		"dotted block export shadows an outer const",
		`const expected = /x/; namespace N { export const @@expected|other@@ = 'ok'; } namespace N.M { ${USE} }`,
		false,
	],
	// Exported constants go through binding-aware write resolution.
	[
		"exported const survives a write to a shadowing parameter",
		`namespace N { export const expected = /x/; export function f(expected) { expected.m = 1; } ${USE} }`,
		true,
	],
	[
		"exported const is vetoed by a write in its namespace",
		`namespace N { export const expected = /x/; function f() { @@expected.m = 1;|@@ } ${USE} }`,
		false,
	],
	[
		"exported const is vetoed by a write in a merged block",
		`namespace N { export const expected = /x/; } namespace N { @@expected.m = 1;|@@ ${USE} }`,
		false,
	],
	[
		"exported const survives a write to a shadowing const",
		`namespace N { export const expected = /x/; { const expected = {}; expected.m = 1; } ${USE} }`,
		true,
	],
	// Shadows the old resolver only knew as parameters or plain lexical statements.
	["destructured parameter shadows", `const expected = /x/; function f({ expected }) { expected.m = 1; } ${USE}`, true],
	["array parameter shadows", `const expected = /x/; function f([expected]) { expected.m = 1; } ${USE}`, true],
	["rest parameter shadows", `const expected = /x/; function f(...[expected]) { expected.m = 1; } ${USE}`, true],
	["catch binding shadows", `const expected = /x/; try {} catch (expected) { expected.m = 1; } ${USE}`, true],
	[
		"destructured catch binding shadows",
		`const expected = /x/; try {} catch ({ expected }) { expected.m = 1; } ${USE}`,
		true,
	],
	[
		"let loop header shadows",
		`const expected = /x/; for (let expected = {}; ; ) { expected.m = 1; break; } ${USE}`,
		true,
	],
	[
		"const for-of header shadows",
		`const expected = /x/; for (const expected of [{}]) { expected.m = 1; } ${USE}`,
		true,
	],
	[
		"destructured for-of header shadows",
		`const expected = /x/; for (const { expected } of [{}]) { expected.m = 1; } ${USE}`,
		true,
	],
	["for-in header shadows", `const expected = /x/; for (const expected in {}) { expected.m = 1; } ${USE}`, true],
	[
		"var shadows inside its function only",
		`const expected = /x/; function f() { var expected = {}; expected.m = 1; } ${USE}`,
		true,
	],
	[
		"a write after the catch clause ends vetoes",
		`const expected = /x/; try {} catch (expected) {} @@expected.m = 1;|@@ ${USE}`,
		false,
	],
	// Angle-bracket assertions are transparent to a write.
	[
		"angle-bracket assertion on a written const",
		`const expected = { m: /x/ }; @@(<{ m: number }>expected).m = 1;|@@ ${USE}`,
		false,
	],
	[
		"angle-bracket assertion on a namespace receiver",
		`namespace N { export const expected = /x/; } @@(<any>N).expected.m = 1;|@@ namespace N { ${USE} }`,
		false,
	],
	[
		"nested angle-bracket assertions",
		`namespace N { export namespace M { export const expected = /x/; } } @@(<any>(<any>N).M).expected.m = 1;|@@ namespace N { export namespace M { ${USE} } }`,
		false,
	],
	// A parameter of a method does not scope its own computed key.
	[
		"class method key writes the outer const",
		`const expected = { m: /x/ }; class C { [@@expected.m = 'k'|'k'@@](expected: unknown) {} } ${USE}`,
		false,
	],
	[
		"object method key writes the outer const",
		`const expected = { m: /x/ }; const o = { [@@expected.m = 'k'|'k'@@](expected: unknown) {} }; ${USE}`,
		false,
	],
	[
		"method body write to its parameter is not a write to the const",
		`const expected = /x/; const o = { m(expected) { expected.m = 1; } }; ${USE}`,
		true,
	],
	[
		"accessor parameter shadows",
		`const expected = /x/; const o = { set s(expected) { expected.m = 1; } }; ${USE}`,
		true,
	],
	[
		"arrow parameter default writes the outer const",
		`const expected = { m: /x/ }; const f = (p = (@@expected.m = 1|1@@)) => p; ${USE}`,
		false,
	],
];

const REGIONS: Row[] = [
	// #1408: names bind exactly the regions the checker gives them.
	[
		"function expression name stays inside the expression",
		`const expected = /x/; const f = function expected() {}; ${USE}`,
		true,
	],
	[
		"function expression name shadows inside",
		`const expected = /x/; const f = function @@expected|other@@() { ${USE} };`,
		false,
	],
	[
		"class expression name shadows inside",
		`const expected = /x/; const k = class @@expected|other@@ { m() { ${USE} } };`,
		false,
	],
	["enum member stays inside its enum", `const expected = /x/; enum E { expected = 1 } ${USE}`, true],
	[
		"enum member shadows inside its enum",
		`const expected = /x/; enum E { @@expected|first@@ = 1, other = ${USE.slice(0, -1)} }`,
		false,
	],
	["class declaration binds its block", `const expected = /x/; { class expected {} } ${USE}`, true],
	["class declaration shadows in its block", `const expected = /x/; { class @@expected|other@@ {} ${USE} }`, false],
	["enum declaration binds its block", `const expected = /x/; { enum expected { A } } ${USE}`, true],
	[
		"instantiated namespace declaration shadows in its namespace",
		`const expected = /x/; namespace O { namespace @@expected|inner@@ { export const v = 1; } ${USE} }`,
		false,
	],
	[
		"module function declaration binds its block",
		`export {}; const expected = /x/; { function expected() {} } ${USE}`,
		true,
	],
	[
		"module function declaration shadows in its block",
		`export {}; const expected = /x/; { function @@expected|other@@() {} ${USE} }`,
		false,
	],
	[
		"var in a static block stays in the block",
		`const expected = /x/; class C { static { var expected = 1; } } ${USE}`,
		true,
	],
	[
		"var in a static block shadows inside it",
		`const expected = /x/; class C { static { var @@expected|other@@ = 1; ${USE} } }`,
		false,
	],
	[
		"a non-null assertion in the expected value is followed",
		`const expected = /x/; expect(x).toMatchObject({ m: expected! });`,
		true,
	],
	[
		"an angle-bracket assertion in the expected value is followed",
		`const expected = /x/; expect(x).toMatchObject({ m: <RegExp>expected });`,
		true,
	],
	["let is not followed", `@@let|const@@ expected = /x/; ${USE}`, false],
	["var is not followed", `@@var|const@@ expected = /x/; ${USE}`, false],
	["using is not followed", `@@using|const@@ expected = /x/; ${USE}`, false],
	[
		"a destructured name is not followed",
		`@@const { expected } = { expected: /x/ };|const expected = /x/;@@ ${USE}`,
		false,
	],
	[
		"a for header const is not followed",
		`@@for (const expected = /x/; ; ) { ${USE} break; }|const expected = /x/; ${USE}@@`,
		false,
	],
	["an import is not followed", `@@import { expected } from "./other";|const expected = /x/;@@ ${USE}`, false],
	["a parameter is not followed", `@@function f(expected = /x/) { ${USE} }|const expected = /x/; ${USE}@@`, false],
	["an ambient namespace const is followed", `declare namespace N { const expected = /x/; ${USE} }`, true],
	[
		"a declared const without an initializer is not followed",
		`@@declare const expected: RegExp;|const expected = /x/;@@ ${USE}`,
		false,
	],
	["a const without an initializer in source is not followed", `const expected@@;| = /x/;@@ ${USE}`, false],
	["a redeclared const is not followed", `const expected = /x/; @@const expected = 'ok';|@@ ${USE}`, false],
	[
		"a redeclared const in a case block is not followed",
		`switch (k) { case 1: const expected = /x/; default: @@const expected = 'ok';|@@ ${USE} }`,
		false,
	],
	["a name that resolves to nothing is not followed", `@@|const expected = /x/;@@ ${USE}`, false],
	["a switch case const is followed", `switch (k) { case 1: const expected = /x/; default: ${USE} }`, true],
	[
		"a shorthand property resolves through the shorthand value",
		`const expected = /x/; expect(x).toMatchObject({ expected });`,
		true,
	],
	[
		"arguments is never followed",
		`{ const arguments = /x/; (function () { expect(x).toMatchObject({ m: arguments }); })(); }`,
		false,
		"a.test.cjs",
	],
];

const WRITES: Row[] = [
	["assignment", `const expected = { m: /x/ }; @@expected.m = 1;|@@ ${USE}`, false],
	["element assignment", `const expected = [/x/]; @@expected[0] = 1;|@@ ${USE}`, false],
	["compound assignment", `const expected = { m: /x/ }; @@expected.n += 1;|@@ ${USE}`, false],
	["postfix increment", `const expected = { m: /x/ }; @@expected.n++;|@@ ${USE}`, false],
	["prefix decrement", `const expected = { m: /x/ }; @@--expected.n;|@@ ${USE}`, false],
	["delete", `const expected = { m: /x/ }; @@delete expected.m;|@@ ${USE}`, false],
	["for-in target", `const expected = { m: /x/ }; @@for (expected.k in {});|@@ ${USE}`, false],
	["for-of target", `const expected = { m: /x/ }; @@for (expected.k of []);|@@ ${USE}`, false],
	["Object.assign first argument", `const expected = { m: /x/ }; @@Object.assign(expected, {});|@@ ${USE}`, false],
	[
		"Object.defineProperty first argument under wrappers",
		`const expected = { m: /x/ }; @@Object.defineProperty((expected satisfies object)!, 'm', {});|@@ ${USE}`,
		false,
	],
	["Object.assign with no arguments", `const expected = { m: /x/ }; Object.assign(); ${USE}`, true],
	["Object.assign second argument is a read", `const expected = { m: /x/ }; Object.assign({}, expected); ${USE}`, true],
	["delete of an object literal with a method", `const expected = /x/; delete ({ m() {} }); ${USE}`, true],
	["array destructuring assignment target", `const expected = { m: /x/ }; @@[expected.m] = [1];|@@ ${USE}`, false],
	["array destructuring rest target", `const expected = { m: /x/ }; @@[...expected.rest] = [1];|@@ ${USE}`, false],
	["array destructuring with a hole", `const expected = { m: /x/ }; @@[, expected.m] = [1, 2];|@@ ${USE}`, false],
	[
		"array destructuring with a default only writes the target",
		`const expected = /x/; let a; [a = expected] = []; ${USE}`,
		true,
	],
	[
		"object destructuring assignment target",
		`const expected = { m: /x/ }; @@({ k: expected.m } = { k: 1 });|@@ ${USE}`,
		false,
	],
	["object destructuring rest target", `const expected = { m: /x/ }; @@({ ...expected.rest } = {});|@@ ${USE}`, false],
	[
		"shorthand destructuring assignment target",
		`const expected = { m: /x/ }; @@({ expected } = { expected: 1 });|@@ ${USE}`,
		false,
	],
	[
		"shorthand destructuring with a default",
		`const expected = { m: /x/ }; @@({ expected = 1 } = {});|@@ ${USE}`,
		false,
	],
	[
		"a write whose base is a conditional writes every name in it",
		`const expected = { m: /x/ }; const other = {}; @@(flag ? expected : other).m = 1;|@@ ${USE}`,
		false,
	],
	[
		"a write whose base is a call writes every name in it",
		`const expected = { m: /x/ }; @@get(expected).m = 1;|@@ ${USE}`,
		false,
	],
	[
		"a write to another name is not a write to the const",
		`const expected = { m: /x/ }; other.m = 1; -expected.n; expected.n + 1; 'n' in expected; ${USE}`,
		true,
	],
	[
		"a write to an unresolved global is not a write to the const",
		`const expected = /x/; globalThis.m = 1; ${USE}`,
		true,
	],
	[
		"a write through a variable's members is not a write to the const",
		`const expected = /x/; const holder = { a: { b: 1 } }; holder.a.b = 1; ${USE}`,
		true,
	],
	[
		"a write through a computed key on a variable is not a write to the const",
		`const expected = /x/; const holder = {}; holder[key].b = 1; ${USE}`,
		true,
	],
	[
		"a write through an import alias",
		`namespace N { export namespace M { export const expected = /x/; } } import A = N.M; @@A.expected.m = 1;|@@ namespace N { export namespace M { ${USE} } }`,
		false,
	],
	[
		"a write through an import-equals alias of the const itself",
		`namespace N { export const expected = { m: /x/ }; } import A = N.expected; @@Object.assign(A, { m: 'ok' });|@@ namespace N { ${USE} }`,
		false,
	],
	[
		"a write whose base is a conditional over an import-equals alias",
		`namespace N { export const expected = { m: /x/ }; } import A = N.expected; const o = {}; @@(flag ? A : o).m = 1;|@@ namespace N { ${USE} }`,
		false,
	],
	[
		"a write to the namespace object through Object.assign",
		`namespace N { export const expected = { m: /x/ }; } @@Object.assign(N, { expected: 'ok' });|@@ namespace N { ${USE} }`,
		false,
	],
	[
		"a write to the namespace object through Object.defineProperty",
		`namespace N { export const expected = { m: /x/ }; } @@Object.defineProperty(N, 'expected', { value: 1 });|@@ namespace N { ${USE} }`,
		false,
	],
	[
		"a write to a nested namespace object",
		`namespace N { export namespace M { export const expected = { m: /x/ }; } } @@Object.assign(N.M, {});|@@ namespace N { export namespace M { ${USE} } }`,
		false,
	],
	[
		"a write whose base is a conditional over namespaces",
		`namespace N { export const expected = { m: /x/ }; } namespace O {} @@(flag ? N : O).expected.m = 1;|@@ namespace N { ${USE} }`,
		false,
	],
	[
		"a write whose base is a comma expression over a namespace",
		`namespace N { export const expected = { m: /x/ }; } @@(0, N).expected.m = 1;|@@ namespace N { ${USE} }`,
		false,
	],
	[
		"a write whose base is a conditional over an alias of the namespace",
		`namespace N { export const expected = { m: /x/ }; } import A = N; const o = {}; @@(flag ? A : o).expected.m = 1;|@@ namespace N { ${USE} }`,
		false,
	],
	[
		"a write through a quoted key",
		`namespace N { export const expected = /x/; } @@N["expected"].m = 1;|@@ namespace N { ${USE} }`,
		false,
	],
	[
		"a write through a template key",
		`namespace N { export const expected = /x/; } @@N[\`expected\`].m = 1;|@@ namespace N { ${USE} }`,
		false,
	],
	[
		"a write through a computed key vetoes every export",
		`namespace N { export const expected = /x/; } @@N[key].m = 1;|@@ namespace N { ${USE} }`,
		false,
	],
	[
		"a write through a computed key vetoes nested exports",
		`namespace N { export namespace M { export const expected = /x/; } } @@N[key].expected.m = 1;|@@ namespace N { export namespace M { ${USE} } }`,
		false,
	],
	[
		"a write through a computed key on another namespace keeps this one",
		`namespace N { export const expected = /x/; } namespace O { export const other = 1; } O[key] = 1; namespace N { ${USE} }`,
		true,
	],
	[
		"a write to a member that is not an export keeps the const",
		`namespace N { export const expected = /x/; } N.other.m = 1; namespace N { ${USE} }`,
		true,
	],
	[
		"a write to a sibling export keeps the const",
		`namespace N { export const expected = /x/; export const other = {}; } N.other.m = 1; namespace N { ${USE} }`,
		true,
	],
];

const BAIL: Row[] = [
	[
		"a write inside a with body leaves the file alone",
		`const expected = /x/; function f(expected) { with (o) { @@expected.m = 1;|@@ } } ${USE}`,
		false,
		"a.test.cjs",
	],
	[
		"a shorthand property inside a with body is not followed",
		`const expected = /x/; @@with (o) |@@{ expect(x).toMatchObject({ expected }); }`,
		false,
		"a.test.cjs",
	],
	[
		"a with body without a write leaves other names alone",
		`const expected = /x/; with (o) { read(expected); } ${USE}`,
		true,
		"a.test.cjs",
	],
	["a parenthesized eval leaves the file alone", `const expected = /x/; @@(eval)(code);|@@ ${USE}`, false],
	["a non-null eval leaves the file alone", `const expected = /x/; @@eval!(code);|@@ ${USE}`, false],
	["an asserted eval leaves the file alone", `const expected = /x/; @@(eval as any)(code);|@@ ${USE}`, false],
	["a direct eval leaves the file alone", `const expected = /x/; @@eval(code);|@@ ${USE}`, false],
	["a Function constructor call leaves the file alone", `const expected = /x/; @@Function(code)();|@@ ${USE}`, false],
	["a new Function leaves the file alone", `const expected = /x/; @@new Function(code)();|@@ ${USE}`, false],
	["another call does not", `const expected = /x/; evaluate(code); ${USE}`, true],
	[
		"a string-named module declaration leaves the file alone",
		`const expected = /x/; @@declare module 'x' { export class other {} }|@@ ${USE}`,
		false,
	],
	[
		"a sloppy block function leaves the file alone",
		`const expected = /x/; function g() { { @@function other() {}|@@ } } ${USE}`,
		false,
	],
	[
		"a sloppy case clause function leaves the file alone",
		`const expected = /x/; switch (k) { case 1: @@function other() {}|@@ } ${USE}`,
		false,
	],
	[
		"a sloppy function under an if leaves the file alone",
		`const expected = /x/; if (k) @@function other() {}|@@ ${USE}`,
		false,
		"a.test.cjs",
	],
	[
		"a strict module block function is the checker's",
		`export {}; const expected = /x/; { function other() {} } ${USE}`,
		true,
	],
	[
		"a sloppy function directly in a function body is fine",
		`const expected = /x/; function g() { function other() {} } const h = () => { function inner() {} }; ${USE}`,
		true,
	],
	[
		"a sloppy function in a namespace, method and static block is fine",
		`const expected = /x/; namespace N { function other() {} } class C { m() { function a() {} } static { function b() {} } } ${USE}`,
		true,
	],
	[
		"a CommonJS module is sloppy",
		`export {}; const expected = /x/; { @@function other() {}|@@ } ${USE}`,
		false,
		"a.test.cts",
	],
];

for (const [group, rows] of [
	["gap", GAPS],
	["region", REGIONS],
	["write", WRITES],
	["bail-out", BAIL],
] as const) {
	test.each(rows)(`${group}: %s`, async (_label, source, followed, name) => {
		const found = await scan(variant(source, 0), name);
		expect(found, found.join("\n")).toHaveLength(followed ? 1 : 0);
		// The control proves a vetoed row is not vacuous: without its marked piece the regex is followed.
		if (!followed && source.includes("@@")) expect(await scan(variant(source, 1), name)).toHaveLength(1);
	});
}

test("a followed row reports the regex with its route", async () => {
	expect(
		await scan(`namespace N.M { export const expected = /x/; } namespace N { export namespace M { ${USE} } }`),
	).toEqual([
		"a.test.ts:1:41: bare /x/ in toMatchObject via `expected` at 1:112 matches any value; use expect.stringMatching(...) or an exact value",
	]);
});

test("script files share one global scope, so their top-level consts are left alone", async () => {
	const regex = "const expected = /x/;\n";
	// One script file keeps the global const.
	expect(await scanAll({ "a.test.ts": `${regex}${USE}` })).toHaveLength(1);
	// Two script files: another file may write it, and a const declared there is never this file's own.
	expect(await scanAll({ "a.test.ts": `${regex}${USE}`, "b.test.ts": "expected.m = 1;" })).toEqual([]);
	expect(await scanAll({ "a.test.ts": regex, "b.test.ts": USE })).toEqual([]);
	// Block scoped consts and module files are not global.
	expect(await scanAll({ "a.test.ts": `{ ${regex}${USE} }`, "b.test.ts": "" })).toHaveLength(1);
	expect(await scanAll({ "a.test.ts": `export {};\n${regex}${USE}`, "b.test.ts": "" })).toHaveLength(1);
	expect(await scanAll({ "a.test.ts": `export {};\n${regex}${USE}`, "b.test.ts": "export {};" })).toHaveLength(1);
	// A module file stays followed even when two script files share the global scope.
	expect(await scanAll({ "a.test.ts": `export {};\n${regex}${USE}`, "b.test.ts": "", "c.test.ts": "" })).toHaveLength(
		1,
	);
	// An exported const of a global namespace merges across script files as well.
	const namespaced = `namespace N { export const expected = { m: /x/ }; ${USE} }`;
	expect(await scanAll({ "a.test.ts": namespaced })).toHaveLength(1);
	expect(await scanAll({ "a.test.ts": namespaced, "b.test.ts": "N.expected.m = 'ok';" })).toEqual([]);
	expect(await scanAll({ "a.test.ts": `export {};\n${namespaced}`, "b.test.ts": "", "c.test.ts": "" })).toHaveLength(1);
});
