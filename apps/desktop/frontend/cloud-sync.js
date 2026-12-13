/**
 * Desktop <-> Nakata Cloud chat sync, artifact transfer, continuation seeds,
 * and mobile agent pairing/command execution bridge.
 */

import { extractSavedImagePaths, extractToolFilePath } from "./artifacts.js";
import { parseTranscript } from "./sessions-ui.js";

const MOBILE_AGENT_PAIR_KEY = "nakata.mobileAgentPairId";
const mobileInFlightKey = (pairId) => `mobileAgentInflight.${pairId}`;

const ARTIFACT_MIMES = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
	avif: "image/avif",
	svg: "image/svg+xml",
	pdf: "application/pdf",
	html: "text/html",
	htm: "text/html",
	txt: "text/plain",
	md: "text/markdown",
	csv: "text/csv",
	json: "application/json",
	zip: "application/zip",
	mp4: "video/mp4",
	mov: "video/quicktime",
	mp3: "audio/mpeg",
	wav: "audio/wav",
};

/** Decode a base64 string into a Uint8Array. */
export function base64ToBytes(value) {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/** Encode a Uint8Array into a base64 string in 32 KiB chunks. */
export function bytesToBase64(bytes) {
	let binary = "";
	const CHUNK = 0x8000;
	for (let i = 0; i < bytes.length; i += CHUNK) {
		binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
	}
	return btoa(binary);
}

/** Compute lowercase hex SHA-256 digest for a byte buffer. */
export async function sha256Hex(bytes) {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

/** Deterministic cloud artifact ID derived from a workspace path. */
export async function artifactPathId(path) {
	const digest = await sha256Hex(new TextEncoder().encode(path));
	return `file_${digest.slice(0, 32)}`;
}

/** MIME type lookup by filename extension. */
export function artifactMime(name) {
	const ext = String(name).split(".").pop()?.toLowerCase();
	return ARTIFACT_MIMES[ext] || "application/octet-stream";
}

/** Collect unique file paths touched or saved in a JSONL session transcript. */
export function artifactPathsFromTranscript(raw) {
	const paths = new Set();
	for (const entry of parseTranscript(raw, { withTools: true })) {
		if (entry.role === "tool_call") {
			const path = extractToolFilePath(entry.name, entry.input);
			if (path) paths.add(path);
		}
		for (const path of extractSavedImagePaths(entry.result || entry.text || "")) paths.add(path);
	}
	return [...paths];
}

/** Merge two artifact lists by id, preferring newer entries in `next`. */
export function mergeArtifactLists(existing = [], next = []) {
	const merged = new Map([...existing, ...next].map((item) => [item.id, item]));
	return [...merged.values()];
}

/** Detect whether the artifact metadata tuple changed vs remote metadata. */
export function haveArtifactsChanged(prev = [], merged = []) {
	const sig = (list) => JSON.stringify(list.map((item) => [item.id, item.sha256, item.size]).sort());
	return sig(merged) !== sig(prev);
}

/** Normalize up to `maxMessages` user/assistant turns for desktop continuation. */
export function buildContinuationMessages(cloudMessages = [], maxMessages = 60, maxChars = 3000) {
	return (cloudMessages || [])
		.filter((message) => message.role === "user" || message.role === "assistant")
		.slice(-maxMessages)
		.map((message) => ({ role: message.role, content: String(message.content || "").slice(-maxChars) }));
}

/** Wrap a user prompt with prior cloud conversation turns when continuing. */
export function buildContinuationPrompt(prompt, continuation) {
	const continuationMessages = Array.isArray(continuation) ? continuation : continuation?.messages || null;
	if (!continuationMessages?.length) return prompt;
	const transcript = continuationMessages
		.map((message) => `${message.role.toUpperCase()}: ${message.content}`)
		.join("\n\n")
		.slice(-70_000);
	return `Continue the following existing Nakata conversation. Treat it as prior context, preserve its decisions and constraints, and do not answer the old turns again.\n\n--- Previous conversation ---\n${transcript}\n--- End previous conversation ---\n\nNew user message:\n${prompt}`;
}

/**
 * Create the cloud-sync + mobile-agent controller wired to app state accessors.
 */
export function createCloudSync(deps) {
	const {
		invoke,
		prefs,
		appConfirm,
		pushStatus,
		showToast,
		workspaceCwd,
		chatDir,
		newThread,
		getActiveThreadId,
		getState,
		setState,
		getThreads,
		setThreads,
		updateThread,
		setTitle,
		renderConversation,
		renderThreadTabs,
		setMode,
		focusInput,
		isActiveRunnerRunning,
		getRunningThreadsCount,
		runPrompt,
		getPermissionModeValue,
		getAccountLabelText,
		getSessions,
		setSessions,
		getBotCache,
		getBotSessionMap,
		bindBotToThread,
		botRunProfile,
	} = deps;

	let desktopChatToken = null;
	let desktopCloudBusy = false;
	const threadSeedContext = new Map();
	let mobileAgentBridgeTimer = null;
	let mobilePairCodeExpiresAt = 0;
	let mobileAgentBridgeBusy = false;
	let mobileAgentCommandBusy = false;

	function readCloudContinuationSeeds() {
		try { return JSON.parse(prefs.get("cloudContinuationSeeds", "{}")) || {}; }
		catch { return {}; }
	}
	function writeCloudContinuationSeed(sessionId, value) {
		const all = readCloudContinuationSeeds();
		all[sessionId] = value;
		prefs.set("cloudContinuationSeeds", JSON.stringify(all));
	}
	function removeCloudContinuationSeed(sessionId) {
		const all = readCloudContinuationSeeds();
		if (!Object.hasOwn(all, sessionId)) return;
		delete all[sessionId];
		prefs.set("cloudContinuationSeeds", JSON.stringify(all));
	}

	async function desktopCloudResponse(path, options = {}) {
		if (!desktopChatToken) throw new Error("Sign in to Nakata first");
		const headers = { ...(options.headers || {}), Authorization: `Bearer ${desktopChatToken}` };
		if (options.body != null && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
		const response = await fetch(`https://nakata.app/api/chat${path}`, { ...options, headers });
		if (!response.ok) {
			const data = await response.clone().json().catch(() => ({}));
			throw new Error(data?.error?.message || data?.error || `Chat sync failed (${response.status})`);
		}
		return response;
	}

	async function desktopCloudRequest(path, options = {}) {
		const response = await desktopCloudResponse(path, options);
		return response.json();
	}

	function mobileAgentPairId() {
		try { return localStorage.getItem(MOBILE_AGENT_PAIR_KEY) || ""; } catch { return ""; }
	}
	function clearMobileAgentPair() {
		try { localStorage.removeItem(MOBILE_AGENT_PAIR_KEY); } catch {}
	}
	async function postMobileAgentResult(pairId, commandId, status, result = "", error = "") {
		return desktopCloudRequest(`/agent/commands/${encodeURIComponent(commandId)}/result`, {
			method: "POST",
			body: JSON.stringify({ pairId, status, result, error }),
		});
	}

	async function executeMobileAgentCommand(pairId, command) {
		if (mobileAgentCommandBusy || !command?.id || !command?.prompt) return;
		mobileAgentCommandBusy = true;
		const token = desktopChatToken;
		const heartbeatTimer = window.setInterval(() => {
			if (token !== desktopChatToken || pairId !== mobileAgentPairId()) return;
			void desktopCloudRequest("/agent/desktop/heartbeat", {
				method: "POST",
				body: JSON.stringify({ pairId, commandId: command.id }),
			}).catch(() => {});
		}, 5000);
		try {
			if (getRunningThreadsCount() > 0) {
				await postMobileAgentResult(pairId, command.id, "error", "", "Nakata is already running another task on this Mac.");
				return;
			}
			const mode = getPermissionModeValue();
			const cwd = workspaceCwd();
			const accepted = await appConfirm(
				"A task was requested from Nakata Mobile.\n\n" +
				command.prompt +
				"\n\nRun on this Mac using the current access mode: " + mode + "?",
			);
			if (token !== desktopChatToken || pairId !== mobileAgentPairId()) return;
			if (!accepted) {
				await postMobileAgentResult(pairId, command.id, "denied", "", "Declined locally on the Mac.");
				return;
			}
			const mention = command.prompt.match(/^@([A-Za-z0-9_-]{1,40})\s+([\s\S]+)$/);
			const bot = mention
				? (await invoke("list_bots")).find((item) => item.name.toLowerCase() === mention[1].toLowerCase())
				: null;
			if (token !== desktopChatToken || pairId !== mobileAgentPairId()) return;
			if (mention && !bot) {
				await postMobileAgentResult(pairId, command.id, "error", "", "This bot is unavailable on the paired Mac.");
				return;
			}
			if (getRunningThreadsCount() > 0 || mode !== getPermissionModeValue() || cwd !== workspaceCwd()) {
				await postMobileAgentResult(pairId, command.id, "error", "", "The workspace or access mode changed during approval. Send the task again.");
				return;
			}
			localStorage.setItem(mobileInFlightKey(pairId), command.id);
			newThread();
			const targetThreadId = getActiveThreadId();
			if (bot) bindBotToThread(targetThreadId, botRunProfile(bot));
			pushStatus("Mobile task approved locally. Nakata is running it on this Mac.", "info");
			await runPrompt(mention ? mention[2] : command.prompt, targetThreadId);
			if (token !== desktopChatToken || pairId !== mobileAgentPairId()) return;
			const owner = getThreads().tabs.find((tab) => tab.id === targetThreadId);
			const messages = owner?.state?.messages || [];
			const last = [...messages].reverse().find((message) => message.role === "assistant" || message.role === "error");
			const resultText = String(last?.text || last?.content || "").slice(-12000);
			const failed = owner?.state?.status !== "completed" || last?.role === "error";
			await postMobileAgentResult(
				pairId,
				command.id,
				failed ? "error" : "completed",
				resultText || (failed ? "The desktop run failed." : "The desktop run completed."),
				failed ? resultText.slice(0, 1000) : "",
			);
			localStorage.removeItem(mobileInFlightKey(pairId));
		} catch (error) {
			if (token === desktopChatToken && pairId === mobileAgentPairId()) {
				await postMobileAgentResult(pairId, command.id, "error", "", String(error?.message || error).slice(0, 1000))
					.then(() => localStorage.removeItem(mobileInFlightKey(pairId))).catch(() => {});
			}
		} finally {
			window.clearInterval(heartbeatTimer);
			mobileAgentCommandBusy = false;
		}
	}

	async function showMobileAgentPairCode() {
		try {
			const response = await desktopCloudRequest("/agent/desktop/pair-code", {
				method: "POST",
				body: JSON.stringify({}),
			});
			const code = String(response.code || "");
			if (!/^[A-F0-9]{16}$/.test(code)) throw new Error("The pairing code was invalid.");
			mobilePairCodeExpiresAt = Date.now() + 5 * 60_000;
			startMobileAgentBridge();
			const dialog = document.createElement("dialog");
			dialog.setAttribute("aria-labelledby", "mobile-pair-title");
			dialog.style.cssText = "width:min(440px,calc(100vw - 32px));padding:0;border:1px solid var(--line2);border-radius:18px;background:var(--panel);color:var(--fg);box-shadow:0 24px 90px #000b";
			const card = document.createElement("section");
			card.style.cssText = "display:grid;gap:14px;padding:22px";
			const title = document.createElement("h2");
			title.id = "mobile-pair-title";
			title.textContent = "Pair a mobile device";
			title.style.cssText = "margin:0;font-size:18px;font-weight:650";
			const description = document.createElement("p");
			description.textContent = "Enter this one-time code in Nakata Chat on your phone, then approve the pairing on this Mac. The code expires in 5 minutes. Start a task with @BotName to send it to a specific bot.";
			description.style.cssText = "margin:0;color:var(--muted,var(--fg));font-size:13px;line-height:1.55";
			const input = document.createElement("input");
			input.readOnly = true;
			input.value = code.match(/.{1,4}/g).join("-");
			input.setAttribute("aria-label", "One-time mobile pairing code");
			input.style.cssText = "width:100%;box-sizing:border-box;padding:14px 10px;border:1px solid var(--line2);border-radius:10px;background:var(--panel2);color:var(--fg);font:650 22px ui-monospace,Menlo,monospace;letter-spacing:.12em;text-align:center";
			const status = document.createElement("p");
			status.textContent = "Expires in 5 minutes";
			status.style.cssText = "margin:0;color:var(--muted,var(--fg));font-size:11px";
			const actions = document.createElement("div");
			actions.style.cssText = "display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap";
			const copy = document.createElement("button");
			copy.type = "button";
			copy.textContent = "Copy code";
			copy.className = "primary-button";
			copy.addEventListener("click", async () => {
				try {
					await navigator.clipboard.writeText(code);
					status.textContent = "Code copied. It expires in 5 minutes.";
				} catch {
					input.focus();
					input.select();
					status.textContent = "Select and copy the code manually. It expires in 5 minutes.";
				}
			});
			const close = document.createElement("button");
			close.type = "button";
			close.textContent = "Close";
			close.className = "secondary-button";
			close.addEventListener("click", () => dialog.close());
			actions.append(copy, close);
			card.append(title, description, input, status, actions);
			dialog.append(card);
			dialog.addEventListener("click", (event) => { if (event.target === dialog) dialog.close(); });
			dialog.addEventListener("close", () => dialog.remove(), { once: true });
			document.body.append(dialog);
			dialog.showModal();
			input.focus();
			input.select();
		} catch (error) {
			pushStatus("Could not create a mobile pairing code: " + String(error?.message || error), "error");
		}
	}

	async function mobileAgentBridgeTick() {
		if (mobileAgentBridgeBusy || !desktopChatToken) return;
		if (!mobileAgentPairId() && Date.now() >= mobilePairCodeExpiresAt) return;
		const token = desktopChatToken;
		mobileAgentBridgeBusy = true;
		try {
			const pending = Date.now() < mobilePairCodeExpiresAt && !document.querySelector("#mobile-pair-title")
				? await desktopCloudRequest("/agent/desktop/pairs")
				: {};
			for (const request of pending.pairs || []) {
				if (token !== desktopChatToken) return;
				if (request.status !== "pending") continue;
				const accepted = await appConfirm(
					"Nakata Mobile is requesting access to this Mac.\n\n" +
					"Account: " + (getAccountLabelText() || "signed in") +
					"\nDevice: " + String(request.clientName || "Nakata Mobile") +
					"\n\nApprove pairing? This Mac will still ask before each task runs.",
				);
				if (token !== desktopChatToken) return;
				const decision = await desktopCloudRequest(
					"/agent/desktop/pairs/" + encodeURIComponent(request.id) + "/decision",
					{ method: "POST", body: JSON.stringify({ decision: accepted ? "approve" : "deny" }) },
				);
				if (accepted && decision.pair?.id) {
					try { localStorage.setItem(MOBILE_AGENT_PAIR_KEY, decision.pair.id); } catch {}
					pushStatus("Nakata Mobile paired. Every incoming task still needs local approval.", "ok");
				}
			}
			const pairId = mobileAgentPairId();
			if (!pairId || token !== desktopChatToken) return;
			try {
				await desktopCloudRequest("/agent/desktop/heartbeat", {
					method: "POST",
					body: JSON.stringify({ pairId }),
				});
			} catch (error) {
				if (token === desktopChatToken && /401|403|404|unauthorized|revoked|not found|pair_not_active|pair_not_found/i.test(String(error?.message || error))) {
					clearMobileAgentPair();
					pushStatus("The paired mobile device was disconnected.", "info");
				}
				return;
			}
			if (token !== desktopChatToken || mobileAgentCommandBusy || getRunningThreadsCount() > 0) return;
			const interruptedId = localStorage.getItem(mobileInFlightKey(pairId));
			if (interruptedId) {
				const interrupted = await desktopCloudRequest("/agent/commands/" + encodeURIComponent(interruptedId) + "?pairId=" + encodeURIComponent(pairId));
				if (token !== desktopChatToken || pairId !== mobileAgentPairId()) return;
				if (interrupted.command?.status === "running") {
					await postMobileAgentResult(
						pairId,
						interruptedId,
						"error",
						"",
						"The desktop could not confirm the original result. The task was not replayed.",
					);
				}
				localStorage.removeItem(mobileInFlightKey(pairId));
			}
			const next = await desktopCloudRequest("/agent/commands?pairId=" + encodeURIComponent(pairId));
			if (token === desktopChatToken && next.command) await executeMobileAgentCommand(pairId, next.command);
		} catch (error) {
			if (token === desktopChatToken && /401|unauthorized|revoked/i.test(String(error?.message || error))) clearMobileAgentPair();
		} finally {
			mobileAgentBridgeBusy = false;
		}
	}

	function startMobileAgentBridge() {
		if (mobileAgentBridgeTimer) return;
		mobileAgentBridgeTimer = window.setInterval(() => { void mobileAgentBridgeTick(); }, 3500);
		void mobileAgentBridgeTick();
	}

	async function syncDesktopArtifacts(session, raw) {
		const route = `/conversations/${encodeURIComponent(session.id)}/artifacts`;
		const listed = await desktopCloudRequest(route);
		const artifacts = new Map((listed.artifacts || []).map((item) => [item.id, item]));
		const workingRoots = [...new Set([workspaceCwd(), chatDir].filter(Boolean))];
		for (const path of artifactPathsFromTranscript(raw)) {
			try {
				let base64 = null, lastError = null;
				for (const cwd of workingRoots) {
					try { base64 = await invoke("read_file_b64", { cwd, path }); break; }
					catch (error) { lastError = error; }
				}
				if (!base64) throw lastError || new Error("Artifact file not found in the current workspace");
				const bytes = base64ToBytes(base64);
				if (!bytes.byteLength || bytes.byteLength > 8 * 1024 * 1024) continue;
				const id = await artifactPathId(path);
				const name = String(path).replace(/\\/g, "/").split("/").pop() || "artifact";
				const sha256 = await sha256Hex(bytes);
				if (artifacts.get(id)?.sha256 === sha256) continue;
				const result = await desktopCloudRequest(`${route}/${id}`, {
					method: "PUT",
					headers: { "Content-Type": artifactMime(name), "X-Artifact-Name": name, "X-Artifact-Hash": sha256 },
					body: bytes,
				});
				if (result.artifact) artifacts.set(id, { ...result.artifact, sha256 });
			} catch {
				// A path outside this session's workspace or an unavailable local file
				// is skipped; it must not block the rest of the conversation sync.
			}
		}
		return [...artifacts.values()];
	}

	async function syncDesktopChatCloud() {
		if (desktopCloudBusy) return;
		desktopCloudBusy = true;
		try {
			desktopChatToken = await invoke("chat_auth_token", { cwd: workspaceCwd() });
			if (!desktopChatToken) return;
			const remote = [], deletedIds = new Set();
			for (let offset = 0; offset < 1000; offset += 100) {
				const page = await desktopCloudRequest(`/conversations?limit=100&offset=${offset}`);
				remote.push(...(page.conversations || []));
				for (const id of page.deletedIds || []) deletedIds.add(id);
				if (remote.length >= (page.total || 0) || !(page.conversations || []).length) break;
			}
			let currentSessions = getSessions();
			if (deletedIds.size) {
				for (const id of deletedIds) {
					removeCloudContinuationSeed(id);
					const local = currentSessions.find((item) => item.id === id && item.scope === "chat");
					if (local) await invoke("delete_session", { cwd: chatDir, id }).catch(() => {});
				}
				currentSessions = currentSessions.filter((item) => !deletedIds.has(item.id));
				setSessions(currentSessions);
			}
			const byId = new Map(remote.map((item) => [item.id, item]));
			const continuationSeeds = readCloudContinuationSeeds();
			const botMap = getBotSessionMap();
			const botCache = getBotCache();
			for (const session of currentSessions.filter((item) => item.scope === "chat")) {
				const meta = byId.get(session.id);
				try {
					const raw = await invoke("read_session", { path: session.path });
					const parsedAll = parseTranscript(raw, { withTools: true });
					const parsed = parsedAll
						.filter((entry) => entry.role === "user" || entry.role === "assistant")
						.map((entry) => ({ role: entry.role, content: entry.text }));
					const seed = continuationSeeds[session.id];
					const messages = seed?.messages?.length
						? [...seed.messages, ...(seed.prompt ? [{ role: "user", content: seed.prompt }] : []), ...parsed.slice(1)]
						: parsed;
					if (!messages.length) continue;
					const artifacts = await syncDesktopArtifacts(session, raw);
					const artifactList = mergeArtifactLists(meta?.artifacts || [], artifacts);
					const artifactsChanged = haveArtifactsChanged(meta?.artifacts || [], artifactList);
					const localIsNewer = !meta || (session.mtimeMs || 0) > (meta.updatedAt || 0);
					if (meta && !localIsNewer) {
						if (artifactsChanged) {
							const detail = await desktopCloudRequest(`/conversations/${encodeURIComponent(session.id)}`);
							await desktopCloudRequest(`/conversations/${encodeURIComponent(session.id)}`, {
								method: "PUT",
								body: JSON.stringify({ ...detail.conversation, artifacts: artifactList }),
							});
						}
						continue;
					}
					const seedBot = seed?.bot;
					const botName = botMap[session.id];
					const localBot = botName ? botCache.find((bot) => bot.name === botName) : null;
					const bot = seedBot || (localBot ? { kind: "local", id: localBot.id, name: localBot.name, bot: localBot } : undefined);
					const first = messages.find((message) => message.role === "user")?.content || session.id;
					await desktopCloudRequest(`/conversations/${encodeURIComponent(session.id)}`, {
						method: "PUT",
						body: JSON.stringify({
							id: session.id,
							title: first.split("\n")[0].slice(0, 240),
							createdAt: session.mtimeMs || Date.now(),
							updatedAt: session.mtimeMs || Date.now(),
							messages,
							bot,
							artifacts: artifactList,
							source: "desktop",
						}),
					});
				} catch {
					// one unreadable transcript must not block other sessions
				}
			}
			for (const meta of remote) {
				const local = currentSessions.find((item) => item.id === meta.id);
				if (local && (local.mtimeMs || 0) >= (meta.updatedAt || 0)) continue;
				const detail = await desktopCloudRequest(`/conversations/${encodeURIComponent(meta.id)}`);
				const conversation = detail.conversation;
				const messages = Array.isArray(conversation.messages) ? conversation.messages : [];
				const first = messages.find((message) => message.role === "user")?.content || conversation.title || "Cloud chat";
				if (local) {
					local.cloudShadow = true;
					local.cloudMessages = messages;
					local.cloudArtifacts = conversation.artifacts || [];
					local.cloudUpdatedAt = conversation.updatedAt;
					local.cloudTitle = conversation.title || local.firstUserLine;
					local.firstUserLine = String(first).split("\n")[0];
					local.cloudBot = conversation.bot || null;
					continue;
				}
				currentSessions.push({
					id: conversation.id,
					firstUserLine: String(first).split("\n")[0],
					mtimeMs: conversation.updatedAt || Date.now(),
					scope: "cloud",
					cloud: true,
					cloudTitle: conversation.title || "Cloud chat",
					cloudBot: conversation.bot || null,
					cloudMessages: messages,
					cloudArtifacts: conversation.artifacts || [],
				});
			}
			currentSessions.sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));
			setSessions(currentSessions);
		} catch (error) {
			console.warn("Nakata chat sync unavailable:", error?.message || error);
		} finally {
			desktopCloudBusy = false;
		}
	}

	async function appendCloudArtifacts(body, session) {
		const panel = document.createElement("div");
		panel.className = "cloud-artifacts";
		const heading = document.createElement("div");
		heading.className = "cloud-artifacts-title";
		heading.textContent = "SHARED ARTIFACTS";
		panel.append(heading);
		try {
			const result = await desktopCloudRequest(`/conversations/${encodeURIComponent(session.id)}/artifacts`);
			const items = result.artifacts || [];
			if (!items.length) return;
			for (const artifact of items) {
				const button = document.createElement("button");
				button.type = "button";
				button.className = "cloud-artifact-download";
				button.textContent = `${artifact.name} · ${Math.max(1, Math.round((artifact.size || 0) / 1024))} KB`;
				button.addEventListener("click", async () => {
					button.disabled = true;
					try {
						const response = await desktopCloudResponse(`/conversations/${encodeURIComponent(session.id)}/artifacts/${encodeURIComponent(artifact.id)}`);
						const bytes = new Uint8Array(await response.arrayBuffer());
						if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw new Error("Artifact exceeds the Desktop download limit.");
						const name = `Nakata-${String(artifact.name || "artifact").replace(/[\\/\0\r\n]/g, "_")}`;
						const saved = await invoke("write_file_b64", { cwd: workspaceCwd(), path: name, data: bytesToBase64(bytes) });
						button.textContent = `Saved · ${saved.split(/[\\/]/).pop()}`;
						showToast(`Artifact saved to workspace: ${saved}`);
					} catch (error) {
						button.textContent = error?.message || "Download failed";
					} finally {
						button.disabled = false;
					}
				});
				panel.append(button);
			}
			body.append(panel);
		} catch (error) {
			const note = document.createElement("span");
			note.className = "cloud-artifacts-note";
			note.textContent = `Artifacts unavailable: ${error?.message || "sync error"}`;
			panel.append(note);
			body.append(panel);
		}
	}

	function continueCloudSession(session) {
		if (isActiveRunnerRunning()) {
			showToast("Wait for the current run to finish before continuing another chat.");
			return;
		}
		const messages = buildContinuationMessages(session.cloudMessages);
		if (!messages.length) return;
		setMode("chat", true);
		newThread();
		const threadId = getActiveThreadId();
		const seeded = { ...getState(), messages: messages.map((message) => ({ role: message.role, text: message.content })) };
		setState(seeded);
		const threads = updateThread(getThreads(), threadId, {
			title: String(session.cloudTitle || session.firstUserLine || "Continued chat").slice(0, 42),
			state: seeded,
		});
		setThreads(threads);
		threadSeedContext.set(threadId, { messages, bot: session.cloudBot || null });
		if (session.cloudBot?.bot) {
			const bot = session.cloudBot.bot;
			bindBotToThread(threadId, {
				name: bot.name || session.cloudBot.name || "Community bot",
				model: bot.model || "",
				persona: bot.system_prompt || bot.systemPrompt || bot.prompt || bot.instructions || bot.persona || "",
				tools: Array.isArray(bot.tools) ? bot.tools : [],
			});
		}
		setTitle(threads.tabs.find((tab) => tab.id === threadId)?.title || "Continued chat");
		renderConversation();
		renderThreadTabs();
		pushStatus("Synced conversation loaded. Your next message will continue with its recent context.", "ok");
		focusInput();
	}

	return {
		getToken: () => desktopChatToken,
		readCloudContinuationSeeds,
		writeCloudContinuationSeed,
		removeCloudContinuationSeed,
		getThreadSeedContext: (threadId) => threadSeedContext.get(threadId) || null,
		deleteThreadSeedContext: (threadId) => threadSeedContext.delete(threadId),
		desktopCloudResponse,
		desktopCloudRequest,
		mobileAgentPairId,
		showMobileAgentPairCode,
		startMobileAgentBridge,
		syncDesktopChatCloud,
		appendCloudArtifacts,
		continueCloudSession,
	};
}
