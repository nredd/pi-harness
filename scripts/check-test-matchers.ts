/**
 * Reject a bare regular expression literal in the expected value of a Vitest `toMatchObject` call (#1299).
 *
 * Vitest's subset equality treats an expected `RegExp` as an object with no own keys, so
 * `expect({ message: "zzz" }).toMatchObject({ message: /x/ })` passes for ANY present value: the
 * regex is never matched. `expect.stringMatching(/x/)` (or an exact string) does what such tests mean.
 * `toEqual`, `toStrictEqual`, `objectContaining` and `arrayContaining` compare a `RegExp` by
 * equality instead, so a bare regex there fails against a string rather than passing vacuously.
 *
 * Syntactic, via the installed `tsgo` parser like `import_audit.ts`: the walk follows object and array
 * literals (and parentheses, `as`, `satisfies`, spreads and both conditional branches) inside each
 * argument, and stops at any other expression. A regex spread into an object (`{ ...(/x/) }`) adds no
 * keys, so it is not an expected value. Calls are recognized as `.toMatchObject(...)` or
 * `["toMatchObject"](...)`.
 *
 * A name (or shorthand property) is followed into its initializer only under ONE conservative rule (#1302,
 * #1315, #1334): the nearest binding in scope is a plain `const name = ...` statement directly in the file, a
 * block, a `switch` case block or a namespace block (unexported and not ambient), or an unambiguous exported
 * const in a namespace and its merged blocks, and no other binding of the name inside that scope could be
 * visible at the use. A `let`, `const` or `using` statement there binds exactly that scope, and so does a name
 * it destructures. A `catch` binding counts as visible in its clause and a `let`/`const`/`using` `for` header
 * (destructured or not) in its statement, a function or class expression name in the expression, and a class,
 * enum, enum member or namespace declaration in its statement's scope (as `tsc` scopes them; unexported and
 * not ambient inside a namespace block). A function declaration binds its statement's scope only in an ES
 * module (strict, not `.cjs`/`.cts`): a sloppy block function is also hoisted to its function (Annex B). Every
 * other binding (`var`, parameter, import, exported namespace member, sloppy function declaration) counts as
 * visible throughout its nearest enclosing function or the file, a superset of its real scope (exported members
 * are #1356), so a binding the resolver does not model precisely can only cause a miss, never a finding. A
 * reused name (`const expected` in each test) resolves per scope; `let`, `var`, `using`, destructured names and
 * free globals are not followed. `arguments` is never
 * followed: every ordinary function binds it implicitly. A `const` fixes the binding, not its contents: it is
 * not followed when its scope holds a write target naming it under any binding (assignment, `++`/`--`,
 * `delete`, a `for...in`/`for...of` target, the first argument of `Object.assign`, `defineProperty`,
 * `defineProperties` or `fromEntries`); a write outside that scope cannot reach it. Writes are not resolved to
 * a binding in general, so writes to other nearer shadowing bindings may still veto (#1356); writes resolved to a
 * shadowing parameter or lexical statement do not. Nor is a use
 * anywhere inside a `with` statement nested in the chosen scope: in its body the object may shadow the name,
 * and its object expression is skipped too although it is evaluated before that (conservative, only a miss).
 * Syntactic, so the temporal dead zone is not modeled: a `const` used in a different `switch` clause than its
 * initializer may be uninitialized at runtime, and the guard still reports it. A write through an alias or a
 * call is not tracked, so a regex later overwritten that way can still be reported. A regex reached through a
 * helper call, `new RegExp(...)` or another module is not seen. Each initializer is walked at most once per
 * matcher call and stored mode, so shared initializers (`const a2 = [a1, a1]`) cost linear work and a revisit
 * adds no finding. Writes are sorted per name and binary searched per use, so many tests each writing their
 * own `expected` cost O(n log n), not quadratic, except when scanning multiple resolved shadowed writes.
 *
 * CLI: `node scripts/check-test-matchers.ts` checks every owned JS/TS test source and exits 1 on findings.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	ClassDeclaration,
	EnumDeclaration,
	Expression,
	FunctionDeclaration,
	Identifier,
	ModuleDeclaration,
	Node,
	SourceFile,
	VariableDeclaration,
	VariableStatement,
} from "typescript/unstable/ast";
import { ModifierFlags, NodeFlags, SyntaxKind } from "typescript/unstable/ast";
import {
	isArrayBindingPattern,
	isArrayLiteralExpression,
	isArrowFunction,
	isAsExpression,
	isBinaryExpression,
	isBindingElement,
	isBlock,
	isCallExpression,
	isCaseBlock,
	isCaseClause,
	isCatchClause,
	isClassDeclaration,
	isClassExpression,
	isClassStaticBlockDeclaration,
	isConditionalExpression,
	isConstructorDeclaration,
	isDefaultClause,
	isDeleteExpression,
	isElementAccessExpression,
	isEnumDeclaration,
	isEnumMember,
	isForInStatement,
	isForOfStatement,
	isForStatement,
	isFunctionDeclaration,
	isFunctionExpression,
	isGetAccessorDeclaration,
	isIdentifier,
	isImportClause,
	isImportEqualsDeclaration,
	isImportSpecifier,
	isMethodDeclaration,
	isModuleBlock,
	isModuleDeclaration,
	isNamespaceImport,
	isNonNullExpression,
	isObjectBindingPattern,
	isObjectLiteralExpression,
	isParameterDeclaration,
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
	isVariableDeclaration,
	isVariableDeclarationList,
	isVariableStatement,
	isWithStatement,
} from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/async";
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

/** Declarations whose identifier `name` binds a value or namespace in some scope of the file. */
const BINDS = [
	isVariableDeclaration,
	isParameterDeclaration,
	isBindingElement,
	isFunctionDeclaration,
	isFunctionExpression,
	isClassDeclaration,
	isClassExpression,
	isImportClause,
	isImportSpecifier,
	isNamespaceImport,
	isImportEqualsDeclaration,
	isEnumDeclaration,
	isEnumMember,
	isModuleDeclaration,
];

/** Nodes that bound every `var`, parameter and function declaration inside them (sloppy block functions included). */
const FUNCTIONS = [
	isFunctionDeclaration,
	isFunctionExpression,
	isArrowFunction,
	isMethodDeclaration,
	isConstructorDeclaration,
	isGetAccessorDeclaration,
	isSetAccessorDeclaration,
];

/** A `let`, `const` or `using` statement binding with the exact scope it binds in. */
interface Lexical {
	declaration: VariableDeclaration;
	scope: Node;
	constant: boolean;
}

/** A statement that binds its name in the scope holding it. */
type Declaring = VariableStatement | FunctionDeclaration | ClassDeclaration | EnumDeclaration | ModuleDeclaration;

/**
 * The exact scope a lexical declaration statement binds in: the file, a block, a `switch` case block or a
 * namespace block. An exported (or ambient, hence implicitly exported) namespace member is also visible in every
 * merged block of that namespace, so it has no single scope here.
 */
function statementScope(statement: Declaring): Node | undefined {
	const parent = statement.parent;
	const scope = isCaseClause(parent) || isDefaultClause(parent) ? parent.parent : parent;
	if (isSourceFile(scope) || isBlock(scope) || isCaseBlock(scope)) return scope;
	const local = (statement.modifierFlags & ModifierFlags.Export) === 0 && (statement.flags & NodeFlags.Ambient) === 0;
	return local && isModuleBlock(scope) ? scope : undefined;
}

/** `binding` as a `let`, `const` or `using` statement with an exact scope, else undefined. */
function lexical(binding: Node): Lexical | undefined {
	if (!isVariableDeclaration(binding)) return undefined;
	const list = binding.parent;
	const statement = list.parent;
	const kind = list.flags & NodeFlags.BlockScoped;
	if (!isVariableDeclarationList(list) || kind === 0 || !isVariableStatement(statement)) return undefined;
	const scope = statementScope(statement);
	return scope && { declaration: binding, scope, constant: kind === NodeFlags.Const };
}

/**
 * A node containing every place a binding other than a followed lexical statement may be visible. Exact for a
 * `catch` binding (its clause), a `let`/`const`/`using` `for` header (its statement), a name destructured
 * from either or from a `let`/`const`/`using` statement (that statement's scope), a function or class expression
 * name (the expression), and a class, enum, enum member or namespace declaration (the scope of its statement, as
 * `tsc` block-scopes enums and namespaces; merged enum and namespace blocks share that scope). A function
 * declaration gets its statement's scope only in `strict` code: a sloppy block function is also hoisted to its
 * function (Annex B). Namespace `var` is limited to its namespace block, and `var` in a static block to that
 * block. Anything else gets its nearest enclosing function (starting above the binding, so a function's own
 * name counts outside it) or the file.
 */
function visibleRegion(binding: Node, strict: boolean): Node {
	if (isFunctionExpression(binding) || isClassExpression(binding)) return binding;
	let declaration = isEnumMember(binding) ? binding.parent : binding;
	if (
		isClassDeclaration(declaration) ||
		isEnumDeclaration(declaration) ||
		isModuleDeclaration(declaration) ||
		(strict && isFunctionDeclaration(declaration))
	) {
		const scope = statementScope(declaration);
		if (scope !== undefined) return scope;
	}
	while (isBindingElement(declaration) || isObjectBindingPattern(declaration) || isArrayBindingPattern(declaration)) {
		declaration = declaration.parent;
	}
	if (isVariableDeclaration(declaration)) {
		const holder = declaration.parent;
		if (isCatchClause(holder)) return holder;
		if ((holder.flags & NodeFlags.BlockScoped) !== 0) {
			const owner = holder.parent;
			if (isForStatement(owner) || isForInStatement(owner) || isForOfStatement(owner)) return owner;
			// The grammar only allows a block-scoped declaration list in a `for` header or a variable statement.
			const scope = statementScope(owner as VariableStatement);
			if (scope !== undefined) return scope;
		}
	}
	let node = binding.parent;
	while (!isSourceFile(node) && !isClassStaticBlockDeclaration(node) && !FUNCTIONS.some((bounds) => bounds(node))) {
		if (
			isVariableDeclaration(declaration) &&
			isModuleBlock(node) &&
			isModuleDeclaration(node.parent) &&
			isIdentifier(node.parent.name)
		)
			break;
		node = node.parent;
	}
	return node;
}

/** Whether `outer` spans `inner`. */
function spans(outer: Node, inner: Node): boolean {
	return inner.pos >= outer.pos && inner.end <= outer.end;
}

/**
 * Whether one of `writes` (sorted by position) lies inside `scope`: binary search for the first write starting at
 * or after `scope`, which lies inside it if any does, since identifiers never overlap. Linear scans per use would
 * make many tests each writing their own `expected` quadratic.
 */
function writtenInside(writes: readonly Node[], scope: Node, resolvedWrites: ReadonlyMap<Node, Node>): boolean {
	let low = 0;
	let high = writes.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if ((writes[middle] as Node).pos < scope.pos) low = middle + 1;
		else high = middle;
	}
	for (let index = low; index < writes.length; index++) {
		const write = writes[index] as Node;
		if (!spans(scope, write)) break;
		const resolved = resolvedWrites.get(write);
		if (resolved === undefined || resolved === scope || !spans(scope, resolved)) return true;
	}
	return false;
}

/**
 * `Object` methods whose first argument counts as written. `fromEntries` never writes its argument; listing
 * it only makes the rule more conservative, which can cause a miss and never a finding.
 */
const OBJECT_WRITERS = new Set(["assign", "defineProperty", "defineProperties", "fromEntries"]);

/** A binding the resolver does not model exactly, with the region it may be visible in. */
interface Loose {
	binding: Node;
	region: Node;
}

/**
 * Every binding the file holds, classified once: `let`/`const`/`using` statements by exact scope and name,
 * the rest by name with their over-approximated regions, and every identifier in a write target by name.
 */
interface FileNames {
	scoped: Map<Node, Map<string, Lexical[]>>;
	loose: Map<string, Loose[]>;
	written: Map<string, Node[]>;
	resolvedWrites: Map<Node, Node>;
	namespaceMembers: Map<Node, Map<string, Lexical[]>>;
	namespaceAccesses: Map<string, Set<string>>;
	propertyAccesses: Set<string>;
}

/** Append `value` to the list under `key` in `map`. */
function append<K, V>(map: Map<K, V[]>, key: K, value: V): void {
	const list = map.get(key);
	if (list) list.push(value);
	else map.set(key, [value]);
}

/** Collect the bindings and the syntactically written names of `file` in one walk. */
function namesOf(file: SourceFile): FileNames {
	const scoped = new Map<Node, Map<string, Lexical[]>>();
	const loose = new Map<string, Loose[]>();
	const written = new Map<string, Node[]>();
	const namespaceMembers = new Map<Node, Map<string, Lexical[]>>();
	const namespaceAccesses = new Map<string, Set<string>>();
	const namespaceGroups = new Map<
		string,
		{ blocks: Node[]; members: Map<string, Lexical[]>; bindings: Map<string, Node[]> }
	>();
	const blockGroups = new Map<Node, string>();
	const declarationGroups = new Map<Node, string>();
	const namespaceScopes = new Map<Node, string>();
	const propertyAccesses = new Set<string>();
	// ES module code is strict. A `.cjs`/`.cts` file counts as a module to `tsgo` but runs as sloppy CommonJS.
	const strict = file.externalModuleIndicator !== undefined && !/\.c[jt]s$/.test(file.fileName);

	/** Mark the base name of `target` (`a` in `(a.b[c]!) as T`), or every name inside a destructuring pattern. */
	function write(target: Node): void {
		let base = target;
		while (
			isParenthesizedExpression(base) ||
			isAsExpression(base) ||
			isSatisfiesExpression(base) ||
			isNonNullExpression(base) ||
			isPropertyAccessExpression(base) ||
			isElementAccessExpression(base)
		) {
			base = base.expression;
		}
		if (isIdentifier(base)) append(written, base.text, base);
		else base.forEachChild(write);
	}

	/** Record `node`'s binding and writes, then recurse; named apart from the matcher walk's `visit` for LCOV. */
	function scan(node: Node): void {
		if (isModuleDeclaration(node) && isIdentifier(node.name)) {
			const parent = node.parent;
			const scope = statementScope(node);
			if (scope !== undefined && !namespaceScopes.has(scope)) namespaceScopes.set(scope, `@${namespaceScopes.size}`);
			const prefix = isModuleDeclaration(parent)
				? declarationGroups.get(parent)
				: scope !== undefined
					? namespaceScopes.get(scope)
					: blockGroups.get(parent);
			if (prefix !== undefined) {
				const key = `${prefix}/${node.name.text}`;
				declarationGroups.set(node, key);
				if (!namespaceGroups.has(key))
					namespaceGroups.set(key, {
						blocks: [],
						members: new Map<string, Lexical[]>(),
						bindings: new Map<string, Node[]>(),
					});
			}
		}
		if (isModuleBlock(node)) {
			const key = declarationGroups.get(node.parent);
			if (key !== undefined) {
				blockGroups.set(node, key);
				(namespaceGroups.get(key) as { blocks: Node[] }).blocks.push(node);
			}
		}
		if (isPropertyAccessExpression(node)) propertyAccesses.add(node.name.text);
		else if (isElementAccessExpression(node))
			propertyAccesses.add(isStringLiteral(node.argumentExpression) ? node.argumentExpression.text : "*");
		if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
			let receiver = node.expression;
			while (
				isParenthesizedExpression(receiver) ||
				isAsExpression(receiver) ||
				isSatisfiesExpression(receiver) ||
				isNonNullExpression(receiver)
			)
				receiver = receiver.expression;
			if (isIdentifier(receiver)) {
				const accesses = namespaceAccesses.get(receiver.text) ?? new Set<string>();
				namespaceAccesses.set(receiver.text, accesses);
				if (isPropertyAccessExpression(node)) accesses.add(node.name.text);
				else accesses.add(isStringLiteral(node.argumentExpression) ? node.argumentExpression.text : "*");
			}
		}
		const bound = BINDS.some((binds) => binds(node)) ? (node as Node & { name?: Node }).name : undefined;
		if (bound !== undefined && isIdentifier(bound)) {
			let statement: Node = node;
			while (isBindingElement(statement) || isObjectBindingPattern(statement) || isArrayBindingPattern(statement)) {
				statement = statement.parent;
			}
			if (isVariableDeclaration(statement) && isVariableDeclarationList(statement.parent))
				statement = statement.parent.parent;
			const key = isModuleBlock(statement.parent) ? blockGroups.get(statement.parent) : undefined;
			const group = key === undefined ? undefined : namespaceGroups.get(key);
			const exported =
				((statement as Node & { modifierFlags: number }).modifierFlags & ModifierFlags.Export) !== 0 ||
				(statement.flags & NodeFlags.Ambient) !== 0;
			if (
				(isVariableStatement(statement) ||
					isFunctionDeclaration(statement) ||
					isClassDeclaration(statement) ||
					isEnumDeclaration(statement) ||
					isModuleDeclaration(statement) ||
					isImportEqualsDeclaration(statement)) &&
				group &&
				exported
			)
				append(group.bindings, bound.text, node);
			const exact = lexical(node);
			if (
				isVariableDeclaration(node) &&
				isVariableDeclarationList(node.parent) &&
				isVariableStatement(node.parent.parent)
			) {
				const block = statement.parent;
				if (group && exported) {
					append(group.members, bound.text, {
						declaration: node,
						scope: block,
						constant: (node.parent.flags & NodeFlags.BlockScoped) === NodeFlags.Const,
					});
				}
			}
			if (exact === undefined) append(loose, bound.text, { binding: node, region: visibleRegion(node, strict) });
			else {
				const byName = scoped.get(exact.scope) ?? new Map<string, Lexical[]>();
				scoped.set(exact.scope, byName);
				append(byName, bound.text, exact);
			}
		}
		if (isBinaryExpression(node)) {
			const operator = node.operatorToken.kind;
			if (operator >= SyntaxKind.FirstAssignment && operator <= SyntaxKind.LastAssignment) write(node.left);
		} else if (isPrefixUnaryExpression(node) || isPostfixUnaryExpression(node)) {
			if (node.operator === SyntaxKind.PlusPlusToken || node.operator === SyntaxKind.MinusMinusToken) {
				write(node.operand);
			}
		} else if ((isForInStatement(node) || isForOfStatement(node)) && !isVariableDeclarationList(node.initializer)) {
			write(node.initializer);
		} else if (isDeleteExpression(node)) {
			write(node.expression);
		} else if (
			isCallExpression(node) &&
			isPropertyAccessExpression(node.expression) &&
			isIdentifier(node.expression.expression) &&
			node.expression.expression.text === "Object" &&
			OBJECT_WRITERS.has(node.expression.name.text)
		) {
			for (const target of node.arguments.slice(0, 1)) write(target);
		}
		node.forEachChild(scan);
	}
	scan(file);
	for (const group of namespaceGroups.values()) {
		for (const block of group.blocks) namespaceMembers.set(block, group.members);
		for (const [name, bindings] of group.bindings) {
			const entries = loose.get(name) as Loose[];
			const declarations = new Set(bindings);
			loose.set(
				name,
				entries.filter(({ binding }) => !declarations.has(binding)),
			);
			for (const binding of bindings) {
				for (const block of group.blocks) append(loose, name, { binding, region: block });
			}
		}
	}
	const resolvedWrites = new Map<Node, Node>();
	// Resolve only writes whose nearest lexical binding is unambiguous. Unknown shadowing and `with` stay
	// conservative: their writes remain in the positional index and veto every enclosing candidate.
	for (const [name, writes] of written) {
		writes.sort((left, right) => left.pos - right.pos);
		for (const write of writes) {
			let dynamic = false;
			for (let node: Node = write; !isSourceFile(node); node = node.parent) {
				if (isWithStatement(node)) dynamic = true;
				const parameters = (loose.get(name) ?? []).filter(({ binding, region }) => {
					let declaration = binding;
					while (
						isBindingElement(declaration) ||
						isObjectBindingPattern(declaration) ||
						isArrayBindingPattern(declaration)
					)
						declaration = declaration.parent;
					return region === node && isParameterDeclaration(declaration);
				});
				if (!dynamic && parameters.length > 0) {
					resolvedWrites.set(write, node);
					break;
				}
				if (scoped.get(node)?.has(name)) {
					if (!dynamic) resolvedWrites.set(write, node);
					break;
				}
			}
		}
	}
	return { scoped, loose, written, resolvedWrites, namespaceMembers, namespaceAccesses, propertyAccesses };
}

/** Report every bare regex literal reachable through literals in the arguments of a `toMatchObject` call. */
export function findVacuousMatchers(file: SourceFile, name: string): string[] {
	const problems: string[] = [];
	let names: FileNames | undefined;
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
	 * The initializer `use` resolves to. Walking out from `use`, the first scope holding a `let`, `const` or
	 * `using` statement binding of the name decides: it is followed only when it is a `const` with an
	 * initializer and no other binding of the name that may be visible at `use` lies inside that scope. The real
	 * binding of `use` lies inside its own scope and may be visible there, so a nearer binding the walk does not
	 * model is caught by that check. A `with` statement passed on the way (whose object could supply the name)
	 * and a `const` whose scope holds a write into the name (under any binding: a write outside that scope
	 * cannot reach it) are never followed, nor is `arguments` (implicitly bound by every ordinary function).
	 * A lexical binding is visible at `use` exactly when its scope is an ancestor, so the only other lexical
	 * bindings that matter are duplicates in the chosen scope: per use, the work is the walk to the root, the
	 * name's loose bindings and a binary search of its writes, never every same-named `const` or write in the file.
	 */
	function constInitializer(use: Identifier): { declaration: Node; initializer: Expression } | undefined {
		names ??= namesOf(file);
		if (use.text === "arguments") return undefined;
		const writes = names.written.get(use.text) ?? [];
		const loose = (names.loose.get(use.text) ?? []).filter(({ region }) => spans(region, use));
		for (let node: Node = use; ; node = node.parent) {
			if (isWithStatement(node)) return undefined;
			const here = names.scoped.get(node)?.get(use.text);
			if (here !== undefined) {
				const { declaration, constant } = here[0] as Lexical;
				const shadowed = here.length > 1 || loose.some(({ binding }) => spans(node, binding));
				const mutated = writtenInside(writes, node, names.resolvedWrites);
				if (!constant || declaration.initializer === undefined || shadowed || mutated) return undefined;
				return { declaration, initializer: declaration.initializer };
			}
			const members = names.namespaceMembers.get(node)?.get(use.text);
			if (members !== undefined) {
				const member = members[0] as Lexical;
				const others = names.loose.get(use.text) as Loose[];
				const declaration = node.parent as ModuleDeclaration;
				const namespace = (declaration.name as Identifier).text;
				const accesses = names.namespaceAccesses.get(namespace);
				if (
					members.length !== 1 ||
					!member.constant ||
					member.declaration.initializer === undefined ||
					others.some(({ binding, region }) => binding !== member.declaration && spans(region, use)) ||
					writes.length > 0 ||
					accesses?.has(use.text) ||
					accesses?.has("*") ||
					(!isSourceFile(declaration.parent) &&
						(names.propertyAccesses.has(use.text) || names.propertyAccesses.has("*")))
				)
					return undefined;
				return { declaration: member.declaration, initializer: member.declaration.initializer };
			}
			if (isSourceFile(node)) return undefined;
		}
	}

	/**
	 * Walk `node`; `stored` is false for an object spread operand, whose own regex contributes no keys.
	 * `via` is the outermost name followed from the matcher argument, reported with the regex.
	 */
	function expected(node: Expression, stored = true, via?: Identifier): void {
		if (isRegularExpressionLiteral(node)) {
			if (!stored) return;
			const route = via ? ` via \`${via.text}\` at ${at(via)}` : "";
			problems.push(`${name}:${at(node)}: bare ${node.text} in ${MATCHER}${route} ${FIX}`);
		} else if (isIdentifier(node)) {
			const resolved = constInitializer(node);
			const seen = walked[Number(stored)] as Set<Node>;
			if (resolved === undefined || seen.has(resolved.declaration)) return;
			seen.add(resolved.declaration);
			expected(resolved.initializer, stored, via ?? node);
		} else if (
			isParenthesizedExpression(node) ||
			isAsExpression(node) ||
			isSatisfiesExpression(node) ||
			isSpreadElement(node)
		) {
			expected(node.expression, stored, via);
		} else if (isConditionalExpression(node)) {
			expected(node.whenTrue, stored, via);
			expected(node.whenFalse, stored, via);
		} else if (isArrayLiteralExpression(node)) {
			for (const element of node.elements) expected(element, true, via);
		} else if (isObjectLiteralExpression(node)) {
			for (const property of node.properties) {
				if (isPropertyAssignment(property)) expected(property.initializer, true, via);
				// The grammar only allows an identifier as a shorthand property name.
				else if (isShorthandPropertyAssignment(property)) expected(property.name as Identifier, true, via);
				else if (isSpreadAssignment(property)) expected(property.expression, false, via);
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

	function visit(node: Node): void {
		if (isCallExpression(node) && isMatcher(node.expression)) {
			for (const seen of walked) seen.clear();
			for (const argument of node.arguments) expected(argument);
		}
		node.forEachChild(visit);
	}

	visit(file);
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
			const problems: string[] = [];
			for (const name of files) {
				const path = join(cwd, name);
				const file = await project.program.getSourceFile(path);
				if (file === undefined) throw new Error(`tsgo did not load '${name}'`);
				problems.push(...findVacuousMatchers(file, name));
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
