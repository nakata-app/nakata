import { spawn } from "node:child_process";
import * as vscode from "vscode";

function explicitConfig<T>(section: string, key: string): T | undefined {
	const inspected = vscode.workspace.getConfiguration(section).inspect<T>(key);
	return inspected?.workspaceFolderValue ?? inspected?.workspaceValue ?? inspected?.globalValue;
}

export function activate(context: vscode.ExtensionContext): void {
	const output = vscode.window.createOutputChannel("Nakata");
	const run = async (): Promise<void> => {
		const prompt = await vscode.window.showInputBox({
			title: "Ask Nakata",
			prompt: "Describe the change or investigation",
			ignoreFocusOut: true,
		});
		if (!prompt?.trim()) return;
		const folder = vscode.workspace.workspaceFolders?.[0];
		if (!folder) {
			void vscode.window.showErrorMessage("Open a workspace before running Nakata.");
			return;
		}
		const executable =
			explicitConfig<string>("nakata", "executable") ??
			explicitConfig<string>("svelka", "executable") ??
			"nakata";
		const model = (
			explicitConfig<string>("nakata", "model") ??
			explicitConfig<string>("svelka", "model") ??
			""
		).trim();
		const args = ["-p", prompt, "--json", ...(model ? ["--model", model] : [])];
		output.clear();
		output.show(true);
		output.appendLine(`Running in ${folder.uri.fsPath}`);
		const child = spawn(executable, args, { cwd: folder.uri.fsPath, shell: false, env: process.env });
		let stdout = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk: Buffer) => output.append(chunk.toString()));
		child.on("error", (error) => {
			output.appendLine(error.message);
			void vscode.window.showErrorMessage(`Nakata could not start: ${error.message}`);
		});
		child.on("close", (code) => {
			for (const line of stdout.trim().split("\n")) {
				try {
					const result = JSON.parse(line) as { result?: string };
					output.appendLine(result.result ?? line);
				} catch {
					output.appendLine(line);
				}
			}
			if (code === 0) void vscode.window.showInformationMessage("Nakata completed.");
			else void vscode.window.showErrorMessage(`Nakata stopped with exit code ${code ?? "unknown"}.`);
		});
	};
	context.subscriptions.push(
		output,
		vscode.commands.registerCommand("nakata.ask", run),
		vscode.commands.registerCommand("svelka.ask", run),
	);
}

export function deactivate(): void {}
