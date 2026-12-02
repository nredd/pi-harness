/**
 * Reject a bare regular expression literal in the expected value of a Vitest `toMatchObject` call (#1299).
 *
 * Vitest's subset equality treats an expected `RegExp` as an object with no own keys, so
 * `expect({ message: "zzz" }).toMatchObject({ message: /x/ })` passes for ANY present value: the
 * regex is never matched. `expect.stringMatching(/x/)` (or an exact string) does what such tests mean.
 * `toEqual`, `toStrictEqual`, `objectContaining` and `arrayContaining` compare a `RegExp` by
 * equality instead, so a bare regex there fails against a string rather than passing vacuously.
 *
 * Parsed and bound by the installed `tsgo` (`typescript/unstable/async`) like `import_audit.ts`: the walk follows
 * object and array literals (and parentheses, `as`, `satisfies`, spreads and both conditional branches) inside
 * each argument, and stops at any other expression. A regex spread into an object (`{ ...(/x/) }`) adds no
 * keys, so it is not an expected value. Calls are recognized as `.toMatchObject(...)` or
 * `["toMatchObject"](...)`.
 *
 * A name (or shorthand property) is followed into its initializer under ONE symbol-based rule (#1302, #1315,
 * #1334, #1356). The checker resolves the use to its declaration symbol, so scoping, shadowing, hoisting,
 * namespace merging (dotted `N.M` and repeated blocks) and exported members are the compiler's, not ours. The
 * name is followed only when that symbol has exactly one declaration, in the same file, which is a plain
 * `const name = ...` statement (not `let`, `var`, `using`, a `for` header, a destructured name, a parameter or
 * an import) with an initializer; an ambient `declare namespace` const that has one is followed like any other. A `const` fixes the binding, not its contents, so it is
 * also not followed when ANY write target in the file resolves, by symbol identity and never by spelling, to
 * it: an assignment, `++`/`--`, `delete`, a `for...in`/`for...of` target, a destructuring assignment target, or
 * the first argument of `Object.assign`, `defineProperty`, `defineProperties` or `fromEntries`, through
 * parentheses, `as`, `satisfies`, `!` and angle-bracket assertions, and through qualified access
 * (`N.M.expected.x = 1`, `N["expected"] = 1`, which follows the namespace exports and import aliases, also
 * for a name written bare through an alias). A write
 * through a computed key that cannot be resolved (`N[key] = 1`) counts as a write to every export of that
 * namespace and the namespaces nested in it. A write whose base is any other expression (`(a || b).m = 1`)
 * counts as a write to every name inside it.
 *
 * Unknown or ambiguous means the guard stays: the checker finds no symbol, the symbol has several
 * declarations, a use inside a `with` body (the object may supply the name, and the checker does not bind it;
 * the `with` object expression is evaluated outside and is followed), `arguments` (every ordinary function binds it implicitly), and a whole file is left alone
 * when it holds a write inside a `with` body, a direct `eval(...)` or `Function(...)`/`new Function(...)` call,
 * a string-named `declare module` (it depends on modules the parse-only project cannot resolve), or, in sloppy
 * code (not an ES module, or `.cjs`/`.cts`), a block-level function declaration (Annex B also hoists it to its
 * function, which the checker does not model). A top-level `const`, or an exported const of a top-level
 * namespace, in a script file is also left alone when the project has several script files, since they share one
 * global scope (global namespaces merge) and the other files' writes are not scanned. The temporal dead zone is not modeled: a `const` used in a different `switch` clause than its
 * initializer may be uninitialized at runtime, and the guard still reports it. A write through an alias or a
 * call is not tracked, so a regex later overwritten that way can still be reported. A regex reached through a
 * helper call, `new RegExp(...)` or another module is not seen. Each initializer is walked at most once per
 * matcher call and stored mode, so shared initializers (`const a2 = [a1, a1]`) cost linear work and a revisit
 * adds no finding. Write targets are resolved once per file, and only when the file has a name to follow.
 *
 * CLI: `node scripts/check-test-matchers.ts` checks every owned JS/TS test source and exits 1 on findings.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	CallExpression,
	ElementAccessExpression,
	Expression,
	Identifier,
	Node,
	PropertyAccessExpression,
	SourceFile,
	VariableDeclaration,
} from "typescript/unstable/ast";
import { NodeFlags, SyntaxKind } from "typescript/unstable/ast";
import {
	isArrayLiteralExpression,
	isArrowFunction,
	isAsExpression,
	isBinaryExpression,
	isBlock,
	isCallExpression,
	isCaseBlock,
	isClassStaticBlockDeclaration,
	isConditionalExpression,
	isConstructorDeclaration,
	isDeleteExpression,
	isElementAccessExpression,
	isForInStatement,
	isForOfStatement,
	isFunctionDeclaration,
	isFunctionExpression,
	isGetAccessorDeclaration,
	isIdentifier,
	isMethodDeclaration,
	isModuleBlock,
	isModuleDeclaration,
	isNewExpression,
	isNonNullExpression,
	isNoSubstitutionTemplateLiteral,
	isObjectLiteralExpression,
	isParenthesizedExpression,
	isPostfixUnaryExpression,
	isPrefixUnaryExpression,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isRegularExpressionLiteral,
	isSatisfiesExpression,
	isSetAccessorDeclaration,
	isShorthandPropertyAssignment,
	isSourceFile,
	isSpreadAssignment,
	isSpreadElement,
	isStringLiteral,
	isTypeAssertion,
	isVariableDeclaration,
	isVariableDeclarationList,
	isVariableStatement,
	isWithStatement,
} from "typescript/unstable/ast/is";
import type { Checker, NodeHandle, Project, Symbol as TsSymbol } from "typescript/unstable/async";
import { API, SymbolFlags } from "typescript/unstable/async";
import { listOwnedTestSources } from "./check-test-tempdirs.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const MATCHER = "toMatchObject";
const FIX = "matches any value; use expect.stringMatching(...) or an exact value";

/** Parse-only project: no lib, no type roots, and no module resolution, so nothing is followed. */
const PARSE_ONLY_OPTIONS = {
	allowJs: true,
	noLib: true,
	noResolve: true,
	types: [],
	target: "esnext",
	module: "esnext",
};

/**
 * `Object` methods whose first argument counts as written. `fromEntries` never writes its argument; listing
 * it only makes the rule more conservative, which can cause a miss and never a finding.
 */
const OBJECT_WRITERS = new Set(["assign", "defineProperty", "defineProperties", "fromEntries"]);

/** Nodes whose body holds the statements of a function or static block. */
const BODIES = [
	isFunctionDeclaration,
	isFunctionExpression,
	isArrowFunction,
	isMethodDeclaration,
	isConstructorDeclaration,
	isGetAccessorDeclaration,
	isSetAccessorDeclaration,
	isClassStaticBlockDeclaration,
];

/** A file's syntactic facts: the write targets the checker must resolve and whether anything defeats resolution. */
interface Scan {
	targets: Expression[];
	opaque: boolean;
	/** Variable declarations whose name another variable statement in the same block declares again. */
	redeclared: Set<Node>;
}

/**
 * Strip the wrappers that leave a value unchanged: parentheses, `as`, `satisfies`, `!` and `<T>x` assertions.
 * Shared by write targets and the expected-value walk so the two cannot drift.
 */
function unwrap(node: Expression): Expression {
	while (
		isParenthesizedExpression(node) ||
		isAsExpression(node) ||
		isSatisfiesExpression(node) ||
		isNonNullExpression(node) ||
		isTypeAssertion(node)
	) {
		node = node.expression;
	}
	return node;
}

/** Whether `callee` is `eval` or `Function`, which can run code that sees and writes any local. */
function isDynamicCode(callee: Expression): boolean {
	return isIdentifier(callee) && (callee.text === "eval" || callee.text === "Function");
}

/** Whether `declaration` is a function declaration that is not directly in a file, namespace or function body. */
function inBlock(declaration: Node): boolean {
	const parent = declaration.parent;
	if (isSourceFile(parent) || isModuleBlock(parent)) return false;
	return !(isBlock(parent) && BODIES.some((bounds) => bounds(parent.parent)));
}

/** Collect the write targets of `file` in source order, and whether the file defeats symbol resolution. */
function scanFile(file: SourceFile): Scan {
	const targets: Expression[] = [];
	// ES module code is strict. A `.cjs`/`.cts` file counts as a module to `tsgo` but runs as sloppy CommonJS.
	const strict = file.externalModuleIndicator !== undefined && !/\.c[jt]s$/.test(file.fileName);
	const redeclared = new Set<Node>();
	let opaque = false;

	/**
	 * Mark variable declarations a sibling statement declares again (`const a = 1; const a = 2`). That is a
	 * runtime SyntaxError, and the checker would resolve the name to the first declaration only.
	 */
	function redeclare(statements: readonly Node[]): void {
		const byName = new Map<string, VariableDeclaration[]>();
		for (const statement of statements) {
			if (!isVariableStatement(statement)) continue;
			for (const declaration of statement.declarationList.declarations) {
				if (!isIdentifier(declaration.name)) continue;
				const same = byName.get(declaration.name.text) ?? [];
				same.push(declaration);
				byName.set(declaration.name.text, same);
				if (same.length > 1) for (const duplicate of same) redeclared.add(duplicate);
			}
		}
	}

	/** Record `node`'s write targets and opacity, then recurse; `inWith` is true inside a `with` statement. */
	function scan(node: Node, inWith: boolean): void {
		const before = targets.length;
		if (isBinaryExpression(node)) {
			const operator = node.operatorToken.kind;
			if (operator >= SyntaxKind.FirstAssignment && operator <= SyntaxKind.LastAssignment) targets.push(node.left);
		} else if (isPrefixUnaryExpression(node) || isPostfixUnaryExpression(node)) {
			if (node.operator === SyntaxKind.PlusPlusToken || node.operator === SyntaxKind.MinusMinusToken) {
				targets.push(node.operand as Expression);
			}
		} else if ((isForInStatement(node) || isForOfStatement(node)) && !isVariableDeclarationList(node.initializer)) {
			targets.push(node.initializer as Expression);
		} else if (isDeleteExpression(node)) {
			targets.push(node.expression);
		} else if (
			isCallExpression(node) &&
			isPropertyAccessExpression(node.expression) &&
			isIdentifier(node.expression.expression) &&
			node.expression.expression.text === "Object" &&
			OBJECT_WRITERS.has(node.expression.name.text)
		) {
			targets.push(...node.arguments.slice(0, 1));
		}
		if (
			((isCallExpression(node) || isNewExpression(node)) && isDynamicCode(unwrap(node.expression))) ||
			(isModuleDeclaration(node) && isStringLiteral(node.name)) ||
			(inWith && targets.length > before) ||
			(!strict && isFunctionDeclaration(node) && inBlock(node))
		) {
			opaque = true;
		}
		if (isSourceFile(node) || isBlock(node) || isModuleBlock(node)) redeclare(node.statements);
		else if (isCaseBlock(node)) redeclare(node.clauses.flatMap((clause) => [...clause.statements]));
		const within = inWith || isWithStatement(node);
		node.forEachChild((child) => scan(child, within));
	}
	scan(file, false);
	return { targets, opaque, redeclared };
}

/** Every identifier in `node`, itself included, in source order. */
function identifiersIn(node: Node): Identifier[] {
	const found: Identifier[] = [];
	const collect = (child: Node): void => {
		if (isIdentifier(child)) found.push(child);
		child.forEachChild(collect);
	};
	collect(node);
	return found;
}

/** A qualified access. */
type Access = PropertyAccessExpression | ElementAccessExpression;

/** The property name a qualified access reads or writes, or undefined for a computed key. */
function keyOf(access: Access): string | undefined {
	if (isPropertyAccessExpression(access)) return access.name.text;
	const key = access.argumentExpression;
	return isStringLiteral(key) || isNoSubstitutionTemplateLiteral(key) ? key.text : undefined;
}

/** What the file's write targets resolve to: written symbol ids, and namespaces written through a computed key. */
interface Writes {
	symbols: Set<number>;
	containers: Set<number>;
}

/** Symbol resolution over the checker of the project that holds the files. */
class Binder {
	private readonly project: Project;
	private readonly checker: Checker;

	constructor(project: Project) {
		this.project = project;
		this.checker = project.checker;
	}

	/** The symbol an identifier resolves to; a shorthand property name resolves to the value it reads or writes. */
	async symbolAt(identifier: Identifier): Promise<TsSymbol | undefined> {
		const parent = identifier.parent;
		if (isShorthandPropertyAssignment(parent) && parent.name === identifier) {
			return await this.checker.getShorthandAssignmentValueSymbol(parent);
		}
		return await this.checker.getSymbolAtLocation(identifier);
	}

	/** The node a symbol's single declaration handle points at. */
	async declarationOf(symbol: TsSymbol): Promise<Node> {
		return (await (symbol.declarations[0] as NodeHandle).resolve(this.project)) as Node;
	}

	/** `symbol` with an import alias followed to what it names. */
	private async follow(symbol: TsSymbol): Promise<TsSymbol> {
		return (symbol.flags & SymbolFlags.Alias) !== 0 ? await this.checker.getAliasedSymbol(symbol) : symbol;
	}

	/** Resolve every write target of `file`. */
	async writes(targets: readonly Expression[]): Promise<Writes> {
		const writes: Writes = { symbols: new Set(), containers: new Set() };
		for (const target of targets) await this.mark(target, writes);
		return writes;
	}

	/** Mark what writing to `target` can change, destructuring patterns included. */
	private async mark(target: Expression, writes: Writes): Promise<void> {
		const node = unwrap(target);
		if (isObjectLiteralExpression(node)) {
			for (const property of node.properties) {
				if (isPropertyAssignment(property)) await this.mark(property.initializer, writes);
				else if (isShorthandPropertyAssignment(property)) await this.markAll(property.name, writes);
				else if (isSpreadAssignment(property)) await this.mark(property.expression, writes);
			}
		} else if (isArrayLiteralExpression(node)) {
			for (const element of node.elements)
				await this.mark(isSpreadElement(element) ? element.expression : element, writes);
		} else if (isBinaryExpression(node)) {
			// A default inside a pattern (`[a = 1] = []`) is an assignment the file scan visits itself.
		} else if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
			await this.markChain(node, writes);
		} else {
			await this.markAll(node, writes);
		}
	}

	/** Mark every symbol an identifier inside `node` resolves to: the conservative answer for an unknown shape. */
	private async markAll(node: Node, writes: Writes): Promise<void> {
		for (const identifier of identifiersIn(node)) {
			const symbol = await this.symbolAt(identifier);
			if (symbol !== undefined) await this.markSymbol(symbol, writes);
		}
	}

	/**
	 * Mark a qualified write (`N.M.expected.x = 1`): the base and every member on the way, following namespace
	 * exports and aliases so that the same declaration is found however it is reached. A computed key on a
	 * namespace marks the whole namespace instead.
	 */
	private async markChain(access: Access, writes: Writes): Promise<void> {
		const links: Access[] = [];
		let base: Expression = access;
		while (isPropertyAccessExpression(base) || isElementAccessExpression(base)) {
			links.push(base);
			base = unwrap(base.expression);
		}
		if (!isIdentifier(base)) return await this.markAll(base, writes);
		let symbol = await this.symbolAt(base);
		symbol = symbol && (await this.follow(symbol));
		for (const link of links.reverse()) {
			if (symbol === undefined) return;
			writes.symbols.add(symbol.id);
			const key = keyOf(link);
			if (key === undefined) {
				writes.containers.add(symbol.id);
				return;
			}
			const member: TsSymbol | undefined =
				(symbol.flags & SymbolFlags.Module) !== 0
					? await this.checker.getMemberInModuleExports(symbol, key)
					: undefined;
			symbol = member && (await this.follow(member));
		}
		if (symbol !== undefined) await this.markSymbol(symbol, writes);
	}

	/**
	 * Mark a written symbol and, for an import alias, what it names. A namespace written as an object
	 * (`Object.assign(N, ...)`, `(flag ? N : O).x.m = 1`) can change any of its exports, so it is also a container.
	 */
	private async markSymbol(symbol: TsSymbol, writes: Writes): Promise<void> {
		for (const written of [symbol, await this.follow(symbol)]) {
			writes.symbols.add(written.id);
			if ((written.flags & SymbolFlags.Module) !== 0) writes.containers.add(written.id);
		}
	}
}

/** Report every bare regex literal reachable through literals in the arguments of a `toMatchObject` call. */
export async function findVacuousMatchers(
	file: SourceFile,
	name: string,
	project: Project,
	sharedGlobals: boolean,
): Promise<string[]> {
	const problems: string[] = [];
	const binder = new Binder(project);
	const facts = scanFile(file);
	let pendingWrites: Promise<Writes> | undefined;
	/**
	 * Declarations already walked for the current matcher call, by stored mode (index 1 = stored). A revisit
	 * reaches the same regex locations again, so skipping it loses no finding, breaks cycles
	 * (`const loop = { m: loop }`), and keeps shared initializers (`const a2 = [a1, a1]`) linear.
	 */
	const walked = [new Set<Node>(), new Set<Node>()];

	function at(node: Node): string {
		const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
		return `${line + 1}:${character + 1}`;
	}

	/**
	 * The initializer `use` resolves to: the checker's symbol for it must have one declaration, a plain
	 * `const` statement with an initializer in this file, that no write target in the file resolves to (see the
	 * file header for what counts as a write and as opaque). A use inside a `with` body is never followed, even
	 * when the checker would resolve it (a shorthand property name does).
	 */
	async function constInitializer(
		use: Identifier,
	): Promise<{ declaration: Node; initializer: Expression } | undefined> {
		if (use.text === "arguments" || facts.opaque) return undefined;
		for (let node: Node = use; !isSourceFile(node); node = node.parent) {
			if (isWithStatement(node.parent) && node.parent.statement === node) return undefined;
		}
		const symbol = await binder.symbolAt(use);
		if (symbol === undefined || symbol.declarations.length !== 1) return undefined;
		const declaration = await binder.declarationOf(symbol);
		if (!isVariableDeclaration(declaration) || declaration.getSourceFile() !== file) return undefined;
		const list = declaration.parent;
		const statement = list.parent;
		if (
			!isVariableDeclarationList(list) ||
			(list.flags & NodeFlags.BlockScoped) !== NodeFlags.Const ||
			!isVariableStatement(statement) ||
			declaration.initializer === undefined ||
			facts.redeclared.has(declaration) ||
			(sharedGlobals && (isSourceFile(statement.parent) || isModuleBlock(statement.parent)))
		) {
			return undefined;
		}
		pendingWrites ??= binder.writes(facts.targets);
		const { symbols, containers } = await pendingWrites;
		if (symbols.has(symbol.id)) return undefined;
		if (isModuleBlock(statement.parent)) {
			for (let parent = await symbol.getParent(); parent !== undefined; parent = await parent.getParent()) {
				if (containers.has(parent.id)) return undefined;
			}
		}
		return { declaration, initializer: declaration.initializer };
	}

	/**
	 * Walk `node`; `stored` is false for an object spread operand, whose own regex contributes no keys.
	 * `via` is the outermost name followed from the matcher argument, reported with the regex.
	 */
	async function expected(node: Expression, stored = true, via?: Identifier): Promise<void> {
		if (isRegularExpressionLiteral(node)) {
			if (!stored) return;
			const route = via ? ` via \`${via.text}\` at ${at(via)}` : "";
			problems.push(`${name}:${at(node)}: bare ${node.text} in ${MATCHER}${route} ${FIX}`);
		} else if (isIdentifier(node)) {
			const resolved = await constInitializer(node);
			const seen = walked[Number(stored)] as Set<Node>;
			if (resolved === undefined || seen.has(resolved.declaration)) return;
			seen.add(resolved.declaration);
			await expected(resolved.initializer, stored, via ?? node);
		} else if (unwrap(node) !== node) {
			await expected(unwrap(node), stored, via);
		} else if (isSpreadElement(node)) {
			// Not in `unwrap`: a spread is not a wrapper in a write target, where it is handled as a rest element.
			await expected(node.expression, stored, via);
		} else if (isConditionalExpression(node)) {
			await expected(node.whenTrue, stored, via);
			await expected(node.whenFalse, stored, via);
		} else if (isArrayLiteralExpression(node)) {
			for (const element of node.elements) await expected(element, true, via);
		} else if (isObjectLiteralExpression(node)) {
			for (const property of node.properties) {
				if (isPropertyAssignment(property)) await expected(property.initializer, true, via);
				// The grammar only allows an identifier as a shorthand property name.
				else if (isShorthandPropertyAssignment(property)) await expected(property.name as Identifier, true, via);
				else if (isSpreadAssignment(property)) await expected(property.expression, false, via);
			}
		}
	}

	/** Whether `callee` names the matcher as `.toMatchObject` or `["toMatchObject"]`. */
	function isMatcher(callee: Expression): boolean {
		if (isPropertyAccessExpression(callee)) return callee.name.text === MATCHER;
		return (
			isElementAccessExpression(callee) &&
			isStringLiteral(callee.argumentExpression) &&
			callee.argumentExpression.text === MATCHER
		);
	}

	const calls: CallExpression[] = [];
	const collect = (node: Node): void => {
		if (isCallExpression(node) && isMatcher(node.expression)) calls.push(node);
		node.forEachChild(collect);
	};
	collect(file);
	for (const call of calls) {
		for (const seen of walked) seen.clear();
		for (const argument of call.arguments) await expected(argument);
	}
	return problems;
}

/**
 * Parse `files` (relative to `cwd`) in one `tsgo` session and collect every finding.
 *
 * The parse-only project lives in a private temporary directory, so the checkout is never written.
 * The directory is removed on every exit, including a failed config write or session close.
 * A file that does not parse is a finding too: matchers in it cannot be trusted to be complete.
 */
export async function checkFiles(cwd: string, files: readonly string[]): Promise<string[]> {
	if (files.length === 0) return [];
	const configDir = mkdtempSync(join(tmpdir(), "pi-test-matchers-"));
	try {
		const configPath = join(configDir, "tsconfig.json");
		writeFileSync(
			configPath,
			JSON.stringify({ compilerOptions: PARSE_ONLY_OPTIONS, files: files.map((file) => join(cwd, file)) }),
		);
		const api = new API({ cwd: configDir });
		try {
			const project = (await api.updateSnapshot({ openProject: configPath })).getProject(configPath);
			if (project === undefined) throw new Error(`tsgo did not open the project '${configPath}'`);
			const loaded: SourceFile[] = [];
			for (const name of files) {
				const file = await project.program.getSourceFile(join(cwd, name));
				if (file === undefined) throw new Error(`tsgo did not load '${name}'`);
				loaded.push(file);
			}
			// Script files share one global scope, so a global `const` or namespace in one can be written from another.
			const scripts = loaded.filter((file) => file.externalModuleIndicator === undefined);
			const problems: string[] = [];
			for (const [index, name] of files.entries()) {
				const path = join(cwd, name);
				const file = loaded[index] as SourceFile;
				problems.push(
					...(await findVacuousMatchers(file, name, project, scripts.length > 1 && scripts.includes(file))),
				);
				for (const issue of await project.program.getSyntacticDiagnostics(path)) {
					const { line, character } = file.getLineAndCharacterOfPosition(issue.pos);
					problems.push(`${name}:${line + 1}:${character + 1}: syntax error: ${issue.text}`);
				}
			}
			return problems;
		} finally {
			await api.close();
		}
	} finally {
		rmSync(configDir, { recursive: true, force: true });
	}
}

/** Check every owned JS/TS test source in the `cwd` checkout. */
export async function checkTestMatchers(cwd: string): Promise<string[]> {
	return await checkFiles(cwd, listOwnedTestSources(cwd));
}

/** Apply the contract at the CLI boundary. */
export async function dispatch(isMain: boolean, check = checkTestMatchers): Promise<void> {
	if (!isMain) return;
	const problems = await check(root);
	for (const problem of problems) console.error(problem);
	process.exitCode = problems.length ? 1 : 0;
}

await dispatch(import.meta.main);
