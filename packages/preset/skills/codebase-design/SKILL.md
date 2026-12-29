---
name: codebase-design
description: Design and repo-tooling rules. Read before the first edit to code, dependencies, scripts, workflows, actions, Make targets or checks, and when designing, reviewing or restructuring a module, its interface or a seam, or when another skill needs the deep-module vocabulary.
---

# Codebase Design

`Smallest change` and `Repo tooling` bind every change; the rest is for shaping a module. A repo's own documented rules win over this file.

## Smallest change

- YAGNI: solve the demonstrated need, not a speculative future one
- Reuse before writing: this repo's pattern, then the standard library, native platform features, installed dependencies. A new dependency comes last
- Fix a bug once, at the shared root cause, after tracing every caller
- Take the smallest diff that works. Delete code before adding an abstraction

## Repo tooling

A repo's tooling is one deep module. The Makefile, or the task runner the repo already has, is its interface: people and CI run the same targets.

- Extend before adding: call an existing tool from a target, or extend the target, script or workflow that is already there. A few lines of logic may stay in the recipe or workflow step. Tests and coverage are no reason to move them into a script
- Define each check once. OS and version matrices live in the CI workflow, and every cell runs the same target
- Tooling for one package lives in that package
- A script that only wraps or checks another script fails the deletion test
- Get the owner's explicit approval before adding a repository-level script, workflow, action, setup module or other entry point, meaning one outside any package. Say what you tried to extend and why it doesn't fit. The owner's own request, or a plan the owner approved, is approval if it names the addition. Make targets and edits to existing files need none. A delegated worker asks its parent. Until the answer comes, finish the rest without it. Quote the approval in the PR

## Deep modules

Design **deep modules**: a lot of behaviour behind a small interface, at a clean seam, testable through that interface.

### Glossary

Use these terms exactly: don't substitute "component", "service", "API", or "boundary".

**Module**: anything with an interface and an implementation. Scale-agnostic: a function, class, package, or tier-spanning slice. _Avoid_: unit.

**Interface**: everything a caller must know to use the module correctly: the type signature, but also invariants, ordering constraints, error modes, required configuration, and performance characteristics. A module has exactly one. _Avoid_: signature, or a TypeScript `interface` (too narrow).

**Implementation**: the code inside a module. Distinct from **Adapter**: a thing can be a small adapter with a large implementation (a Postgres repo) or a large adapter with a small implementation (an in-memory fake). Reach for "adapter" when the seam is the topic; "implementation" otherwise.

**Depth**: leverage at the interface. The amount of behaviour a caller (or test) can exercise per unit of interface they have to learn, not a ratio of lines. A module is **deep** when a large amount of behaviour sits behind a small interface, **shallow** when the interface is nearly as complex as the implementation.

**Seam** _(Michael Feathers)_: a place where you can alter behaviour without editing in that place; the *location* at which a module's interface lives. Where to put the seam is its own design decision, distinct from what goes behind it. _Avoid_: boundary (overloaded with DDD's bounded context).

**Adapter**: a concrete thing that satisfies an interface at a seam. Describes *role*, not substance.

**Leverage**: what callers get from depth. More capability per unit of interface they learn. One implementation pays back across N call sites and M tests.

**Locality**: what maintainers get from depth. Change, bugs, knowledge, and verification concentrate in one place rather than spreading across callers.

### Principles

- **Depth is a property of the interface, not the implementation.** A deep module can be internally composed of small, mockable, swappable parts; they just aren't part of the interface. A module can have **internal seams** (private to its implementation, used by its own tests) as well as the **external seam** at its interface.
- **The deletion test.** Imagine deleting the module. If complexity vanishes, it was a pass-through. If complexity reappears across N callers, it was earning its keep.
- **The interface is the test surface.** Callers and tests cross the same seam. If you want to test *past* the interface, the module is probably the wrong shape.
- **One adapter means a hypothetical seam. Two adapters means a real one.** Don't introduce a seam unless something actually varies across it.

### Designing for testability

1. **Accept dependencies, don't create them.** `processOrder(order, paymentGateway)`, not `new StripeGateway()` inside it.
2. **Return results, don't produce side effects.** `calculateDiscount(cart): Discount`, not `cart.total -= discount`.
3. **Small surface area.** Fewer methods = fewer tests. Fewer params = simpler test setup.

### Going deeper

- **Deepening a cluster given its dependencies**, see [DEEPENING.md](DEEPENING.md): dependency categories, seam discipline, and replace-don't-layer testing.
- **Exploring alternative interfaces**, see [DESIGN-IT-TWICE.md](DESIGN-IT-TWICE.md): only when explicitly requested, because it fans out parallel sub-agents.
- Project domain language: read `GLOSSARY.md` when the repo has one, so module names match it.
