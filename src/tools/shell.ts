// Native shell selection shared by foreground and background command runners.
// The tool keeps its historical "Bash" name for permission-rule compatibility,
// but Windows commands run in Windows PowerShell without requiring Git Bash/WSL.

export interface ShellCommand {
	file: string;
	args: string[];
}

export function resolveProcessTreeKill(
	pid: number,
	platform: NodeJS.Platform = process.platform,
): ShellCommand | null {
	if (platform !== "win32") return null;
	return {
		file: "taskkill.exe",
		args: ["/PID", String(pid), "/T", "/F"],
	};
}

export function posixShellScript(command: string): string {
	return `exec 2>&1\n${command}`;
}

export function powershellScript(command: string): string {
	return [
		"$global:LASTEXITCODE = 0",
		"& {",
		command,
		"} 2>&1",
		"$svelkaSuccess = $?",
		"$svelkaExitCode = $LASTEXITCODE",
		"if ($svelkaExitCode -ne 0) { exit $svelkaExitCode }",
		"if (-not $svelkaSuccess) { exit 1 }",
	].join("\n");
}

export function resolveShellCommand(
	command: string,
	platform: NodeJS.Platform = process.platform,
): ShellCommand {
	if (platform === "win32") {
		return {
			file: "powershell.exe",
			args: [
				"-NoLogo",
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				powershellScript(command),
			],
		};
	}
	return {
		file: "/bin/bash",
		args: ["-c", posixShellScript(command)],
	};
}
