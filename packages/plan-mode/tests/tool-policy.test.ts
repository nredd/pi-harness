import assert from "node:assert/strict";
import { test } from "vitest";
import planMode, {
	canSelectToolInPlanMode,
	classifyPlanModeTool,
	isSafeCommand,
	withRequiredPlanModeTools,
} from "../src/plan-mode.ts";
import {
	findBlockedCommandSegment,
	findBlockedPowerShellCommandSegment,
	findBlockedSshExecCall,
	isSafeCommand as isPolicySafeCommand,
	isSafePowerShellCommand,
	readCommand,
} from "../src/tool-policy.ts";
import { builtinTool, createPlanContext, createPlanPi, extensionTool } from "./fixtures/support.ts";

const HOME_POLICY = { workingDirectory: "/work", platform: "darwin", homeDir: "/isolated/home" } as const;

test("reviewed Git inspections accept only the exact no optional locks flag", () => {
	for (const [command, accepted] of [
		["git --no-optional-locks status --short", true],
		["git --no-pager --no-optional-locks -C . status", true],
		["git --no-optional-locks", false],
		["git --optional-locks status", false],
		["git --no-optional-locks=true status", false],
		["git --no-optional-locks -c color.ui=false status", false],
		["git --no-optional-locks -C /outside status", false],
		["git --no-optional-locks checkout main", false],
		["git --no-optional-locks diff --ext-diff", false],
	] as const) {
		assert.equal(isPolicySafeCommand(command, {}, HOME_POLICY), accepted, command);
		assert.equal(isSafePowerShellCommand(command, {}, HOME_POLICY), accepted, command);
	}
	assert.equal(
		findBlockedCommandSegment("git --no-optional-locks status && touch output", {}, HOME_POLICY),
		"touch output",
	);
	assert.equal(
		findBlockedPowerShellCommandSegment("git --no-optional-locks status; Remove-Item output", {}, HOME_POLICY),
		"Remove-Item output",
	);
});

test("injected homes govern trusted tilde roots for Bash and PowerShell", () => {
	const policy = { ...HOME_POLICY, trustedDirectories: ["/isolated/home/trusted"] };
	for (const command of ["cd ~/trusted && git status", "git -C ~/trusted status"]) {
		assert.equal(isPolicySafeCommand(command, {}, policy), true, command);
		assert.equal(isPolicySafeCommand(command, {}, { ...policy, homeDir: "/other/home" }), false, command);
	}
	assert.equal(isSafePowerShellCommand("git -C ~/trusted status", {}, policy), true);
	assert.equal(isSafePowerShellCommand("git -C ~other/trusted status", {}, policy), false);
});

test("injected homes keep rejecting other users' tildes and traversal on the Bash path", () => {
	const policy = { ...HOME_POLICY, trustedDirectories: ["~/trusted"] };
	assert.equal(isPolicySafeCommand("git -C ~/trusted status", {}, policy), true);
	for (const command of [
		"cd ~other/trusted && git status",
		"git -C ~other/trusted status",
		"cd ~/trusted/.. && git status",
		"git -C ~/trusted/../escape status",
	]) {
		assert.equal(isPolicySafeCommand(command, {}, policy), false, command);
		assert.equal(findBlockedCommandSegment(command, {}, policy), command.split(" && ")[0]);
	}
	assert.equal(
		isPolicySafeCommand(
			"git -C /isolated/home/trusted status",
			{},
			{ ...HOME_POLICY, trustedDirectories: ["~other/trusted"] },
		),
		false,
	);
});

test("Plan registration forwards its injected home to Bash and PowerShell trusted roots", async () => {
	const home = "/isolated/home";
	const trusted = `${home}/trusted`;
	const mock = createPlanPi({
		activeTools: ["bash", "powershell"],
		allTools: [builtinTool("bash"), builtinTool("powershell")],
	});
	planMode(mock.pi, {
		homeDir: home,
		readSettings: async () => ({
			kind: "loaded" as const,
			settings: {
				thinkingLevel: "inherit" as const,
				defaultPlanTools: ["bash", "powershell"],
				trustedDirectories: ["~/trusted"],
			},
		}),
	});
	const context = createPlanContext();
	await mock.handlers.get("session_start")?.[0]?.({ reason: "startup" }, context.ctx);
	await mock.commands.get("plan")?.handler("start", context.ctx);
	const hook = mock.handlers.get("tool_call")?.[0];

	for (const [toolName, command] of [
		["bash", `git -C ${trusted} status`],
		["powershell", `git -C ${trusted} status`],
	] as const) {
		assert.equal(await hook?.({ toolName, input: { command } }, context.ctx), undefined, toolName);
	}
	for (const [toolName, command] of [
		["bash", `git -C ${home}/untrusted status`],
		["powershell", `git -C ${home}/untrusted status`],
	] as const) {
		assert.equal(
			((await hook?.({ toolName, input: { command } }, context.ctx)) as { block?: boolean } | undefined)?.block,
			true,
			toolName,
		);
	}
});

test("tool selection allows safe built-ins and non-built-ins only", () => {
	type PlanTool = Parameters<typeof canSelectToolInPlanMode>[0];
	assert.equal(canSelectToolInPlanMode(builtinTool("read") as PlanTool), true);
	assert.equal(canSelectToolInPlanMode(builtinTool("powershell") as PlanTool), true);
	assert.equal(canSelectToolInPlanMode(builtinTool("edit") as PlanTool), false);
	assert.equal(canSelectToolInPlanMode(extensionTool("custom") as PlanTool), true);
	assert.equal(canSelectToolInPlanMode(extensionTool("edit") as PlanTool), true);
	assert.deepEqual(withRequiredPlanModeTools(["read", "plan_mode_question", "read"]), [
		"read",
		"plan_mode_question",
		"plan_mode_complete",
	]);
});

test("isSafeCommand permits read-only command lists and rejects shell mutation", () => {
	for (const command of [
		"git status --short && git diff --check",
		"git branch --show-current",
		"git remote get-url origin",
		"rg -n 'plan' src | head -20",
		"rg '*.ts' src",
		"rg '$value' README.md",
		"rg -n -i 'freelo|32681564' AGENTS.md README.md docs .agents --glob '*.md' --glob '*.yaml'",
		"grep -i freelo AGENTS.md",
		"git grep -i freelo",
		"npm test -- --help",
		"npm run typecheck",
		"cargo test --no-run",
		"sed -n '1,20p' file.ts",
	]) {
		assert.equal(isSafeCommand(command), true, command);
	}
	for (const command of [
		"rm -rf build",
		"npm install",
		"echo $(rm file)",
		"git log *",
		"git log {--output=log.txt,HEAD}",
		'rg "$value" README.md',
		"cat file > copy",
		"git status; touch file",
		"cat file & touch file",
		"find . -delete",
		"find . -exec rm {} ;",
		"npm test -i",
		"sed -i 's/a/b/' file",
		"sed -ni 's/a/b/' file",
		"sed -n 'w output' input",
		"sed -n 'e touch output' input",
		"uniq input output",
		"diff left right --output=diff.txt",
		"sort --compress-program='touch output' input",
		"sort -T /tmp input",
		"git grep --open-files-in-pager='sh -c touch output' pattern",
		"git grep -O'sh -c touch output' pattern",
		"git grep -O 'sh -c touch output' pattern",
		"git branch -D old",
		"git branch --unset-upstream",
		"git branch --set-upstream-to=origin/main",
		"git remote add origin url",
		"git remote set-head origin -a",
		"git remote set-branches origin main",
		"npm audit --fix",
		"npm audit fix",
		"env sh -c 'touch file'",
		"date --set tomorrow",
		"sort input -o output",
		"sort -o/tmp/output input",
		"tree -o output",
		"find . -fprint output",
		"find . -fprint0 output",
		"fd pattern --exec touch file",
		"fd pattern -x rm {}",
		"rg pattern --pre 'touch file'",
		"bat file --pager 'sh -c touch file'",
		"git diff --ext-diff",
		"git log --output=log.txt",
		"git remote update",
		"tsc --noEmit --incremental --tsBuildInfoFile info.tsbuildinfo",
		"tsc --noEmit --generateTrace trace",
		"go build ./cmd/app",
		"cargo build",
		"npm run build",
		"awk 'BEGIN { system(\"touch file\") }'",
		"rg x || (echo bad > file)",
		"cat <<EOF",
		"unknown-command --dry-run",
		"",
	]) {
		assert.equal(isSafeCommand(command), false, command);
	}
});

test("Bash policy permits only conservative local system diagnostics", () => {
	assert.equal(isSafeCommand("hostname"), true);
	for (const command of ["hostname changed-host", "hostname -F hostname.txt"]) {
		assert.equal(isSafeCommand(command), false, command);
	}

	for (const command of [
		"tasklist",
		"tasklist /V /FO CSV /NH",
		'tasklist /FI "STATUS eq running"',
		"tasklist /M ntdll.dll /SVC",
	]) {
		assert.equal(isSafeCommand(command, {}, { platform: "win32" }), true, command);
	}
	for (const command of [
		"tasklist /S remote-host",
		"tasklist /U account",
		"tasklist /P secret",
		"tasklist /FO HTML",
		"tasklist /FI",
		"tasklist /unknown",
	]) {
		assert.equal(isSafeCommand(command, {}, { platform: "win32" }), false, command);
	}
	assert.equal(isSafeCommand("tasklist", {}, { platform: "linux" }), false);
});

test("blocked command diagnostics identify the first rejected segment", () => {
	const accepted = "git status --short && git diff --cached | head -20";
	const singleBlocked = "touch output";
	const compoundBlocked = "git status --short && git reset --hard && git diff --cached | touch output";
	const unsupportedSyntax = "  git status --short && cat file > copy  ";

	assert.equal(findBlockedCommandSegment(accepted), undefined);
	assert.equal(findBlockedCommandSegment(singleBlocked), singleBlocked);
	assert.equal(findBlockedCommandSegment(compoundBlocked), "git reset --hard");
	assert.equal(findBlockedCommandSegment(unsupportedSyntax), unsupportedSyntax.trim());
	assert.equal(findBlockedCommandSegment("   "), "(empty command)");
	for (const command of [accepted, singleBlocked, compoundBlocked, unsupportedSyntax, "   "]) {
		assert.equal(isSafeCommand(command), findBlockedCommandSegment(command) === undefined, command);
	}
});

test("configured safe subcommands trust individual Bash and PowerShell commands", () => {
	const safeSubcommands = { kubectl: ["apply"], "Invoke-Trusted": ["run"] };
	for (const command of [
		"kubectl apply -f deployment.yaml",
		"git status && kubectl apply -f deployment.yaml",
		"  kubectl apply --dangerously-anything",
		"kubectl apply -f deployment.yaml && git status",
		"git status | kubectl apply -f -",
	]) {
		assert.equal(isSafeCommand(command, safeSubcommands), true, command);
		assert.equal(findBlockedCommandSegment(command, safeSubcommands), undefined, command);
	}
	for (const command of [
		"Invoke-Trusted run",
		"Get-Location; Invoke-Trusted run",
		"Invoke-Trusted run; Get-Location",
	]) {
		assert.equal(isSafePowerShellCommand(command, safeSubcommands), true, command);
		assert.equal(findBlockedPowerShellCommandSegment(command, safeSubcommands), undefined, command);
	}

	assert.equal(
		findBlockedCommandSegment("kubectl apply -f deployment.yaml && rm -rf build", safeSubcommands),
		"rm -rf build",
	);
	for (const command of [
		"kubectl apply -f deployment.yaml > result.txt",
		"kubectl apply $(cat generated-args)\nrm -rf build",
		'kubectl apply "$(cat generated-args)"',
		"kubectl applies -f deployment.yaml",
		"Kubectl apply -f deployment.yaml",
		"git status && kubectl apply -f deployment.yaml && touch x",
	]) {
		assert.equal(isSafeCommand(command, safeSubcommands), false, command);
	}
	for (const command of [
		"Invoke-Trusted run; Remove-Item -Recurse src",
		"Invoke-Trusted run > result.txt",
		"Invoke-Trusted run $(Remove-Item src)",
		"Invoke-Trusted runner; Remove-Item src",
	]) {
		assert.equal(isSafePowerShellCommand(command, safeSubcommands), false, command);
	}
});

test("a configured prefix ending in a non-alphanumeric character is bounded by itself", () => {
	const safeSubcommands = { kubectl: ["get pods/"] };
	assert.equal(isSafeCommand("kubectl get pods/web-1", safeSubcommands), true);
	assert.equal(isSafeCommand("kubectl get pods", safeSubcommands), false);
	assert.equal(isSafeCommand("kubectl get podsx", { kubectl: ["get pods"] }), false);
	assert.equal(isSafeCommand("kubectl get pods -o wide", { kubectl: ["get pods"] }), true);
});

test("piping into an interpreter is rejected even for configured prefixes", () => {
	const safeSubcommands = { kubectl: ["get"], sh: ["-c"], python3: ["-c"] };
	for (const command of [
		"kubectl get pods | sh",
		"kubectl get pods | bash -s",
		"git status | /bin/zsh",
		"git log | python3 -c 'print(1)'",
		"git log | python3.12",
		"git log | node",
		"git log | perl -e 1",
		"git log | ruby",
		"git log | xargs rm",
		"git log | sh -c ls",
	]) {
		assert.equal(isSafeCommand(command, safeSubcommands), false, command);
	}
});

test("PowerShell policy permits reviewed inspection commands", () => {
	for (const command of [
		"Get-ChildItem -Filter *.ts",
		"Get-Content -LiteralPath 'README file.md'",
		"gEt-LoCaTiOn",
		"Get-Item Env:PI_MODEL",
		"Get-Location",
		"Resolve-Path .",
		"Select-String -Path README.md -Pattern 'Plan mode'",
		"Test-Path packages\\pi-plan-mode",
		"Get-Content README.md | Select-String -Pattern Plan",
		"Get-ChildItem packages; Measure-Object",
		"Get-ChildItem | Sort-Object Name | Format-Table Name",
		"Write-Output 'safe; Remove-Item README.md'",
		"Write-Output '$env:PI_MODEL'",
		"Write-Output 'status'; git status --short",
		"git log -1 --oneline",
	]) {
		assert.equal(isSafePowerShellCommand(command), true, command);
	}
});

test("PowerShell policy permits only conservative local process and service queries", () => {
	for (const command of [
		"Get-Process",
		"Get-Process -Name pwsh",
		"Get-Process -Id 123 -Module",
		"Get-Process pwsh -IncludeUserName | Format-Table Name,Id",
		"Get-Service",
		"Get-Service -Name sshd -RequiredServices",
		"Get-Service -DisplayName 'Windows Update'",
		"Get-Service win* | Sort-Object DisplayName",
	]) {
		assert.equal(isSafePowerShellCommand(command), true, command);
	}
	for (const command of [
		"Get-Process -ComputerName remote-host",
		"Get-Process -CimSession remote-host",
		"Get-Process -InputObject process",
		"Get-Process -Name",
		"Get-Process one two",
		"Get-Service -ComputerName remote-host",
		"Get-Service -CimSession remote-host",
		"Get-Service -InputObject service",
		"Get-Service -Name",
		"Get-Process | Stop-Process",
		"Get-Service | Stop-Service",
		"gps pwsh",
		"gsv sshd",
	]) {
		assert.equal(isSafePowerShellCommand(command), false, command);
	}
});

test("PowerShell policy rejects mutation and dynamic execution syntax", () => {
	for (const command of [
		"Remove-Item README.md",
		"Set-Content README.md changed",
		"New-Item output.txt",
		"Copy-Item source target",
		"Invoke-Expression 'Get-ChildItem'",
		"Start-Process git",
		"Get-Content README.md > copy.md",
		"Get-Content $env:PI_SESSION_FILE",
		"Get-Content $(Get-Location)",
		"Get-ChildItem | ForEach-Object { Remove-Item $_ }",
		"& 'git' status",
		"[System.IO.File]::Delete('README.md')",
		'Get-Content `"README.md`"',
		"git reset --hard",
		"git status; Remove-Item README.md",
		"Get-ChildItem && Remove-Item README.md",
		"Get-ChildItem || Set-Content README.md changed",
		"Get-Content README.md | Tee-Object copy.md",
		"Test-Path README.md ? Get-Content README.md : Remove-Item README.md",
		"Get-ChildItem ?? Remove-Item README.md",
		"Get-ChildItem ! Remove-Item README.md",
		"git --% status; Remove-Item README.md",
		"Get-ChildItem # comment",
		"npm test",
		"node --version",
		"cmd /c dir",
		"powershell -Command Get-ChildItem",
		"Get-Content README.md\nRemove-Item README.md",
		"",
	]) {
		assert.equal(isSafePowerShellCommand(command), false, command);
	}
});

test("PowerShell policy rejects unsupported quote and statement syntax", () => {
	for (let codePoint = 0x2018; codePoint <= 0x201e; codePoint += 1) {
		const quote = String.fromCodePoint(codePoint);
		const command = `Write-Output ${quote}safe${quote}`;
		assert.equal(isSafePowerShellCommand(command), false, command);
		assert.equal(findBlockedPowerShellCommandSegment(command), command);
	}

	for (const command of [
		'Write-Output "safe\u201d; Remove-Item README.md \u201c"',
		"Write-Output 'safe\u2019; Remove-Item README.md \u2018'",
		"Write-Output one && Write-Output two",
		"Write-Output one || Write-Output two",
	]) {
		assert.equal(isSafePowerShellCommand(command), false, command);
		assert.equal(findBlockedPowerShellCommandSegment(command), command);
	}
});

test("PowerShell diagnostics identify the first rejected segment", () => {
	const accepted = "Get-ChildItem -Force; git status --short | Select-String modified";
	const blocked = "Get-ChildItem; git status --short | Remove-Item README.md; Get-Location";
	const unsupported = " Get-Content README.md > copy.md ";

	assert.equal(findBlockedPowerShellCommandSegment(accepted), undefined);
	assert.equal(findBlockedPowerShellCommandSegment(blocked), "Remove-Item README.md");
	assert.equal(findBlockedPowerShellCommandSegment(unsupported), unsupported.trim());
	assert.equal(findBlockedPowerShellCommandSegment("   "), "(empty command)");
});

test("PowerShell policy trusts configured Git and gh subcommands for their own segment only", () => {
	assert.equal(isSafePowerShellCommand("git rev-parse --show-toplevel"), false);
	assert.equal(isSafePowerShellCommand("git rev-parse --show-toplevel", { git: ["rev-parse"] }), true);
	assert.equal(isSafePowerShellCommand("gh issue view 973 --json number,title"), false);
	assert.equal(isSafePowerShellCommand("gh issue view 973 --json number,title", { gh: ["issue view"] }), true);
	assert.equal(isSafePowerShellCommand("gh issue view 973; Get-Location", { gh: ["issue view"] }), true);
	assert.equal(isSafePowerShellCommand("gh issue view 973; Remove-Item -Recurse src", { gh: ["issue view"] }), false);
	assert.equal(isSafePowerShellCommand("Get-ChildItem | pwsh", {}), false);
});

test("configured Git subcommands are additive, exact, and trusted for their own segment", () => {
	const cases = [
		["rev-parse", "git rev-parse --show-toplevel"],
		["blame", "git blame --no-textconv -- path/to/file"],
		["describe", "git describe --always"],
		["merge-base", "git merge-base HEAD origin/main"],
		["ls-tree", "git ls-tree HEAD path/to/dir"],
		["cat-file", "git cat-file -p HEAD"],
	] as const;

	for (const [subcommand, command] of cases) {
		assert.equal(isSafeCommandWithPolicy(command), false, `default: ${command}`);
		assert.equal(isSafeCommandWithPolicy(command, { git: [subcommand] }), true, `configured: ${command}`);
	}
	assert.equal(
		isSafeCommandWithPolicy("git rev-parse --show-toplevel | head -1", {
			git: ["rev-parse"],
		}),
		true,
	);
	assert.equal(
		isSafeCommandWithPolicy("git rev-parse --show-toplevel && git status --short", {
			git: ["rev-parse"],
		}),
		true,
	);
	assert.equal(
		isSafeCommandWithPolicy("git rev-parse --show-toplevel && git blame -- file", {
			git: ["rev-parse"],
		}),
		false,
		"other segments are validated independently",
	);
	assert.equal(
		isSafeCommandWithPolicy("git rev-parse --show-toplevel | touch output", {
			git: ["rev-parse"],
		}),
		false,
	);
	assert.equal(isSafeCommandWithPolicy("git rev-parser --show-toplevel", { git: ["rev-parse"] }), false);
});

test("configured gh paths are exact and trusted for their own segment", () => {
	const cases = [
		["pr view", "gh pr view 218 --json number,title,state"],
		["pr list", "gh pr list --limit 20 --json=number,title"],
		["issue view", "gh issue view 212 --comments --json number,title"],
		["issue list", "gh issue list --state open --json number,title"],
	] as const;

	for (const [path, command] of cases) {
		assert.equal(isSafeCommandWithPolicy(command), false, `default: ${command}`);
		assert.equal(isSafeCommandWithPolicy(command, { gh: [path] }), true, `configured: ${command}`);
	}
	const allGh = { gh: cases.map(([path]) => path) };
	for (const command of [
		"gh pr merge 218",
		"gh pr close 218",
		"gh issue edit 212 --title changed",
		"gh alias list",
		"gh --repo owner/repo pr view 218",
		"gh pr --help view",
	]) {
		assert.equal(isSafeCommandWithPolicy(command, allGh), false, command);
	}
	for (const command of [
		"gh pr view 218",
		"gh pr list --limit 20",
		"gh issue view 212 --web",
		"gh issue list --state open",
		"gh pr view 218 --web",
		"gh pr view $PI_PLAN_GH_ARGUMENTS",
	]) {
		assert.equal(isSafeCommandWithPolicy(command, allGh), true, command);
	}
	for (const command of ["gh pr view 218 > output", "gh pr view 218 && gh pr merge 218"]) {
		assert.equal(isSafeCommandWithPolicy(command, allGh), false, command);
	}
});

test("arbitrary configured Git subcommands skip argument checks but not shell syntax checks", () => {
	for (const command of [
		"git cat-file --filters HEAD",
		"git cat-file -p HEAD --output=copy",
		"git blame --textconv -- path/to/file",
		"git rev-parse $PI_PLAN_GIT_ARGUMENTS",
	]) {
		assert.equal(isSafeCommandWithPolicy(command, { git: ["cat-file", "blame", "rev-parse"] }), true, command);
	}
	assert.equal(isSafeCommandWithPolicy("git checkout main"), false);
	assert.equal(isSafeCommandWithPolicy("git checkout main", { git: ["checkout"] }), true);
	assert.equal(isSafeCommandWithPolicy("git status > status.txt"), false);
	assert.equal(isSafeCommandWithPolicy("git status > status.txt", { git: ["status"] }), false);
	assert.equal(isSafeCommandWithPolicy("git rev-parse HEAD && rm -rf build", { git: ["rev-parse"] }), false);
	assert.equal(isSafeCommandWithPolicy('git rev-parse "$(rm -rf build)"', { git: ["rev-parse"] }), false);
});

test("Git validators allow ordinary inspection while rejecting explicit helpers", () => {
	for (const command of [
		"git diff",
		"git diff --cached",
		"git diff --stat",
		"git diff --no-ext-diff",
		"git diff --no-textconv",
		"git diff --check",
		"git diff --no-ext-diff --no-textconv HEAD~1",
		"git show HEAD",
		"git show --stat --oneline HEAD",
		"git show --no-textconv HEAD",
		"git log -p -1",
		"git log -p -1 HEAD -- path/to/file",
		"git log -U3 -1",
		"git log --binary -1",
		"git log --patch-with-stat -1",
		"git log -Ssecret -1",
		"git log -Gsecret -1",
		"git log --find-object=0123456789abcdef -1",
		"git log -p --no-textconv -1",
		"git remote show -n origin",
		"printf 'cached diff:\\n' && git diff --cached | head -20",
	]) {
		assert.equal(isSafeCommandWithPolicy(command), true, command);
	}
	for (const command of [
		"git diff --ext-diff",
		"git show --textconv HEAD",
		"git log --show-signature -1",
		"git log --format=%G? -1",
		"git log --output=history.txt -1",
		"git status --help",
		"git remote show origin",
	]) {
		assert.equal(isSafeCommandWithPolicy(command), false, command);
	}
	assert.equal(isSafeCommandWithPolicy("git blame -- path/to/file", { git: ["blame"] }), true);
	assert.equal(isSafeCommandWithPolicy("git blame --textconv -- path/to/file", { git: ["blame"] }), true);
});

test("tool policy classifies built-ins and extension tools consistently", () => {
	type PlanTool = Parameters<typeof classifyPlanModeTool>[0];
	assert.equal(classifyPlanModeTool(builtinTool("read") as PlanTool), "read-only");
	assert.equal(classifyPlanModeTool(builtinTool("bash") as PlanTool), "limited");
	assert.equal(classifyPlanModeTool(builtinTool("powershell") as PlanTool), "limited");
	assert.equal(classifyPlanModeTool(builtinTool("write") as PlanTool), "blocked");
	assert.equal(classifyPlanModeTool(extensionTool("custom") as PlanTool), "user-opt-in");
});

const configuredPolicy = { git: ["cat-file"], gh: ["pr view"], ssh: ["home"] };

test("Bash policy validates configured Git and gh commands after prefix mismatches", () => {
	for (const command of [
		'git --no-pager cat-file -p "HEAD"',
		"git --no-pager cat-file --batch",
		"git --no-pager cat-file --batch-check",
		"grep escaped\\ file README.md",
		"sed -En '1,10p' README.md",
		"gh  pr view 1 --json number",
		"gh api repos/nredd/pi-harness --method GET",
	]) {
		assert.equal(isPolicySafeCommand(command, configuredPolicy), true, command);
	}
	for (const command of [
		"git --no-pager cat-file --filters HEAD",
		"git --no-pager cat-file --textconv HEAD",
		"git -c core.pager=cat cat-file -p HEAD",
		"gh  pr view 1 --web --json number",
		"gh  pr view 1 --json=",
		"gh  pr view 1",
		"gh api repos/nredd/pi-harness -X POST",
	]) {
		assert.equal(isPolicySafeCommand(command, configuredPolicy), false, command);
	}
});

test("PowerShell policy validates configured Git and gh commands after prefix mismatches", () => {
	for (const command of ['git --no-pager cat-file -p "HEAD"', "gh  pr view 'it''s' --json=number"]) {
		assert.equal(isSafePowerShellCommand(command, configuredPolicy), true, command);
	}
	for (const command of [
		"git --no-pager cat-file --filters HEAD",
		"gh  pr view 1 --web --json number",
		"gh api repos/nredd/pi-harness --method POST",
	]) {
		assert.equal(isSafePowerShellCommand(command, configuredPolicy), false, command);
	}
});

test("remote policy validates configured Git and gh commands after prefix mismatches", () => {
	for (const command of ['git --no-pager cat-file -p "HEAD"', "gh  pr view 1 --json number"]) {
		assert.equal(findBlockedSshExecCall({ host: "home", command }, configuredPolicy), undefined, command);
	}
	for (const command of [
		"git --no-pager cat-file --filters HEAD",
		"gh  pr view 1 --web --json number",
		"gh api repos/nredd/pi-harness --method POST",
	]) {
		assert.match(findBlockedSshExecCall({ host: "home", command }, configuredPolicy) ?? "", /remote command/, command);
	}
});

type TestSafeSubcommands = Record<string, readonly string[] | undefined>;
const isSafeCommandWithPolicy = isSafeCommand as unknown as (
	command: string,
	safeSubcommands?: TestSafeSubcommands,
) => boolean;

test("active Plan mode blocks update_steps and blocked built-ins at the tool hook", async () => {
	const mock = createPlanPi({
		activeTools: ["read", "bash", "update_steps", "danger"],
		allTools: [builtinTool("read"), builtinTool("bash"), builtinTool("danger"), extensionTool("edit")],
	});
	planMode(mock.pi);
	const context = createPlanContext();
	await mock.handlers.get("session_start")?.[0]?.({ reason: "startup" }, context.ctx);
	const hook = mock.handlers.get("tool_call")?.[0];
	const inactiveHelper = await hook?.({ toolName: "plan_mode_complete", input: { plan: "# invalid" } }, context.ctx);
	assert.deepEqual(inactiveHelper, {
		block: true,
		reason: "plan_mode_complete is only available while Plan mode is active.",
	});
	await mock.commands.get("plan")?.handler("start", context.ctx);
	const blocked = await hook?.({ toolName: "update_steps", input: {} }, context.ctx);
	const blockedBuiltin = await hook?.({ toolName: "danger", input: {} }, context.ctx);
	const allowed = await hook?.({ toolName: "read", input: {} }, context.ctx);
	const optedInExtension = await hook?.({ toolName: "edit", input: {} }, context.ctx);
	assert.deepEqual(blocked, {
		block: true,
		reason: "Plan mode blocks update_steps because it tracks execution progress rather than conversational planning.",
	});
	assert.deepEqual(blockedBuiltin, {
		block: true,
		reason: "Plan mode blocks tool 'danger' because its built-in policy is blocked and settings cannot enable it.",
	});
	assert.equal(allowed, undefined);
	assert.deepEqual(optedInExtension, {
		block: true,
		reason: "Plan mode blocks mutating tool 'edit'.",
	});

	await mock.handlers.get("session_shutdown")?.[0]?.({ reason: "reload" }, context.ctx);
	assert.deepEqual(await hook?.({ toolName: "read", input: {} }, context.ctx), {
		block: true,
		reason: "Plan mode blocks tool 'read' because workflow ownership is unavailable.",
	});
});

test("ssh_exec without a command or configured hosts fails closed", () => {
	assert.equal(
		findBlockedSshExecCall({ host: "box", cwd: "/srv" }, { ssh: ["box"] }),
		"remote command: (empty command)",
	);
	assert.equal(readCommand({ command: 42 }), "");
	assert.equal(findBlockedSshExecCall({ host: "box", command: "ls" }), "host 'box' is not a configured ssh prefix");
});

test("an unset safe-subcommand entry grants nothing", () => {
	assert.equal(findBlockedCommandSegment("kubectl get pods", { kubectl: undefined }), "kubectl get pods");
	assert.equal(isPolicySafeCommand("kubectl get pods", { kubectl: ["get"] }), true);
});

test("an interpreter reached through a path or .exe is still rejected after a pipe", () => {
	assert.equal(findBlockedCommandSegment("cat a | /usr/bin/python3 -", {}), "/usr/bin/python3 -");
	assert.equal(
		findBlockedPowerShellCommandSegment("Get-ChildItem | C:\\Windows\\System32\\cmd.exe /c dir", {}),
		"C:\\Windows\\System32\\cmd.exe /c dir",
	);
});

test("empty quoted command words are not commands", () => {
	assert.equal(isPolicySafeCommand("''"), false);
	assert.equal(isPolicySafeCommand('ls && ""'), false);
	assert.equal(isSafePowerShellCommand("'' Get-ChildItem"), false);
	assert.equal(isSafePowerShellCommand("Get-Process ''"), false);
});

test("unterminated quotes and trailing escapes reject the whole Bash command", () => {
	for (const command of ['echo "open', "echo 'open", "ls \\"]) {
		assert.equal(findBlockedCommandSegment(command), command);
	}
});

test("curl and gh api value flags consume only their own value", () => {
	assert.equal(isPolicySafeCommand("curl --silent https://example.com"), true);
	assert.equal(isPolicySafeCommand("curl -HAccept:json https://example.com"), true);
	// An attached value must not swallow the following option.
	assert.equal(isPolicySafeCommand("curl -HAccept:json -o out https://example.com"), false);
	assert.equal(isPolicySafeCommand("curl -H Accept:json -o out https://example.com"), false);
	assert.equal(isPolicySafeCommand("gh api -HAccept:json repos/a/b"), true);
	assert.equal(isPolicySafeCommand("gh api -HAccept:json -f k=v repos/a/b"), false);
	assert.equal(isPolicySafeCommand("gh api -H Accept:json -f k=v repos/a/b"), false);
});

test("sort rejects an attached temporary directory", () => {
	assert.equal(isPolicySafeCommand("sort -T/tmp input.txt"), false);
	assert.equal(isPolicySafeCommand("sort -r input.txt"), true);
});

test("tool version probes and package runners need a known read-only subcommand", () => {
	assert.equal(isPolicySafeCommand("node --version"), true);
	assert.equal(isPolicySafeCommand("npm -v"), false);
	assert.equal(isPolicySafeCommand("npm run"), false);
	assert.equal(isPolicySafeCommand("npm run lint"), true);
	assert.equal(isPolicySafeCommand("cargo --verbose"), false);
	assert.equal(isPolicySafeCommand("cargo test"), true);
});

test("tasklist /M takes a module name only when one follows", () => {
	const win32 = { platform: "win32" } as const;
	assert.equal(isPolicySafeCommand("tasklist /M /SVC", {}, win32), true);
	assert.equal(isPolicySafeCommand("tasklist /M", {}, win32), true);
	assert.equal(isPolicySafeCommand("tasklist /M /S remote-host", {}, win32), false);
});

test("PowerShell query options need a value", () => {
	assert.equal(isSafePowerShellCommand("Get-Process -Name pwsh"), true);
	assert.equal(isSafePowerShellCommand("Get-Process -Name"), false);
	assert.equal(isSafePowerShellCommand("Get-Service -Name -Include"), false);
});

test("git remote lists bare and refuses an option terminator before show remotes", () => {
	const git = { git: [] };
	assert.equal(isPolicySafeCommand("git remote -v", git), true);
	assert.equal(isPolicySafeCommand("git remote show -n origin", git), true);
	assert.equal(isPolicySafeCommand("git remote show -- origin", git), false);
});

test("gh paths without a read validator stay blocked", () => {
	const configured = { gh: ["pr view"] };
	assert.equal(isPolicySafeCommand("gh pr view 1 --json title", configured), true);
	assert.equal(isPolicySafeCommand("gh pr list --json title", configured), false);
	assert.equal(isPolicySafeCommand("gh repo view --json name", configured), false);
});

test("an ssh prefix that ends inside a quote cannot carry the remote command", () => {
	assert.equal(isPolicySafeCommand("ssh 'box ls'", { ssh: ["'box"] }), false);
});

test("gh --json needs a field list", () => {
	// The doubled space skips the configured-prefix fast path, so the read validator decides.
	const configured = { gh: ["pr view"] };
	assert.equal(isPolicySafeCommand("gh pr  view 1 --json number", configured), true);
	assert.equal(isPolicySafeCommand("gh pr  view 1 --json", configured), false);
	assert.equal(isPolicySafeCommand("gh pr  view 1 --json --web", configured), false);
});
