/**
 * Composer media controllers:
 * - File/image/video/audio attachments, paste, drag-drop, thumbnails
 * - Dictation (WebKit SpeechRecognition)
 * - Hands-free voice loop (listen -> send -> speak -> listen)
 * - Identify Music (Shazam mic capture card)
 */

import {
	MAX_ATTACHMENTS,
	attachmentKind,
	buildPrompt,
	formatSize,
	maxBytesFor,
	splitAttachmentRefs,
} from "./attachments.js";

function bytesToBase64(bytes) {
	let binary = "";
	const CHUNK = 0x8000;
	for (let i = 0; i < bytes.length; i += CHUNK) {
		binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
	}
	return btoa(binary);
}

/**
 * Pick best dropped image URL from DataTransfer strings (uri-list, dragged
 * `<img src>`, or plain data:/image URL). Returns null if none.
 */
export function pickDroppedImageUrl(uriList, html, plain) {
	const fromList = (uriList || "")
		.split(/\r?\n/)
		.map((s) => s.trim())
		.find((s) => s && !s.startsWith("#"));
	if (fromList) return fromList;
	const match = (html || "").match(/<img[^>]+src=["']([^"']+)["']/i);
	if (match) return match[1];
	const text = (plain || "").trim();
	if (/^data:image\//i.test(text)) return text;
	if (/^https?:\/\/\S+\.(?:png|jpe?g|gif|webp|avif|svg)(?:[?#]\S*)?$/i.test(text)) return text;
	return null;
}

/** Strip markdown code fences, links, and formatting so speech stays natural prose. */
export function speakableText(markdown, limit = 1200) {
	return String(markdown ?? "")
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/https?:\/\/\S+/g, " ")
		.replace(/^[\s>#-]+/gm, "")
		.replace(/[*_~]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, limit);
}

/** Pick supported MediaRecorder MIME type for mic capture. */
export function pickAudioMime(recorderClass = globalThis.MediaRecorder) {
	for (const m of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/aac"]) {
		if (recorderClass && recorderClass.isTypeSupported?.(m)) return m;
	}
	return "";
}

/**
 * Setup composer attachments, dictation, voice conversation, and Shazam music ID.
 */
export function setupComposerMedia(deps) {
	const {
		invoke,
		prefs,
		i18n,
		showToast,
		pushStatus,
		togglePlusMenu,
		resizeInput,
		form,
		input,
		runPrompt,
	} = deps;

	const attachButton = document.querySelector("#attach-button");
	const attachInput = document.querySelector("#attach-input");
	const referenceInput = document.querySelector("#reference-input");
	const attachmentRow = document.querySelector("#attachment-row");

	let attachments = [];
	let attachmentQueue = Promise.resolve();
	let attachmentGeneration = 0;
	const attachmentPreviews = new Map();
	let dictation = null;
	const voice = { active: false, phase: null, recognition: null, restart: 0, speakTimer: 0 };

	function attachmentChip(name, kind, previewUrl, sizeLabel) {
		const chip = document.createElement("span");
		chip.className = `attach-chip${previewUrl ? " has-thumb" : ""}`;
		chip.title = name;
		if (previewUrl && kind === "image") {
			const img = document.createElement("img");
			img.className = "attach-thumb";
			img.alt = name;
			img.src = previewUrl;
			chip.append(img);
		}
		const label = document.createElement("span");
		label.className = "attach-name";
		const icon = kind === "video" ? "🎬 " : kind === "audio" ? "🎵 " : "";
		label.textContent = sizeLabel ? `${icon}${name} · ${sizeLabel}` : `${icon}${name}`;
		chip.append(label);
		return chip;
	}

	function fillUserMessage(node, text) {
		const { text: body, refs } = splitAttachmentRefs(text);
		node.textContent = body;
		if (refs.length === 0) return;
		const strip = document.createElement("div");
		strip.className = "message-attachments";
		for (const ref of refs) {
			const chip = attachmentChip(ref.name, ref.kind, attachmentPreviews.get(ref.path));
			if (ref.role) {
				const role = document.createElement("span");
				role.className = "attach-role-tag";
				role.textContent = ref.role;
				chip.append(role);
			}
			strip.append(chip);
		}
		node.append(strip);
	}

	function renderAttachmentRow() {
		attachmentRow.replaceChildren();
		if (attachments.length === 0) {
			attachmentRow.hidden = true;
			return;
		}
		attachmentRow.hidden = false;
		for (const [index, file] of attachments.entries()) {
			const chip = attachmentChip(file.name, file.kind, file.previewUrl, formatSize(file.bytes));
			chip.title = file.savedPath ?? file.path;
			if (file.kind === "image") {
				const role = document.createElement("select");
				role.className = "attachment-role";
				role.setAttribute("aria-label", "Reference role for " + file.name);
				for (const value of ["MODEL", "PRODUCT", "BACKGROUND", "POSE", "STYLE", "REFERENCE"]) {
					const option = document.createElement("option");
					option.value = value;
					option.textContent = value === "MODEL" ? "Model" : value === "PRODUCT" ? "Product" : value === "BACKGROUND" ? "Background" : value === "POSE" ? "Pose" : value === "STYLE" ? "Style" : "Reference";
					role.append(option);
				}
				role.value = file.referenceRole || "REFERENCE";
				role.addEventListener("change", () => { file.referenceRole = role.value; });
				chip.append(role);
			}
			const remove = document.createElement("button");
			remove.type = "button";
			remove.className = "chip-remove";
			remove.textContent = "×";
			remove.setAttribute("aria-label", `Remove ${file.name}`);
			remove.addEventListener("click", () => {
				attachments.splice(index, 1);
				if (file.previewUrl) {
					URL.revokeObjectURL(file.previewUrl);
					attachmentPreviews.delete(file.savedPath);
				}
				renderAttachmentRow();
			});
			chip.append(remove);
			attachmentRow.append(chip);
		}
	}

	async function readAttachedFile(file, generation, referenceRole) {
		if (generation !== attachmentGeneration) return;
		if (attachments.length >= MAX_ATTACHMENTS) {
			pushStatus(`Attachment limit reached (${MAX_ATTACHMENTS})`, "warn");
			return;
		}
		const name = file.name || (file.type?.startsWith("image/") ? `pasted.${file.type.slice(6).replace("jpeg", "jpg")}` : "attachment");
		const head = new Uint8Array(await file.slice(0, 8192).arrayBuffer());
		if (generation !== attachmentGeneration) return;
		const kind = attachmentKind(name, head);
		const cap = maxBytesFor(kind);
		if (file.size > cap) {
			pushStatus(`Skipped ${name} (${formatSize(file.size)} exceeds ${formatSize(cap)})`, "warn");
			return;
		}
		if (kind === "video" || kind === "audio") {
			const fingerprint = `${name}:${file.size}:${Array.from(head.slice(0, 64)).join(".")}`;
			if (attachments.some((attached) => attached.fingerprint === fingerprint)) return;
			const CHUNK = 4 * 1024 * 1024;
			pushStatus(i18n("Attaching {name} ({size})…", { name, size: formatSize(file.size) }));
			let savedPath = null;
			try {
				for (let offset = 0; offset < file.size; offset += CHUNK) {
					const chunk = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer());
					if (generation !== attachmentGeneration) return;
					savedPath = await invoke("append_attachment", { path: savedPath, name, data: bytesToBase64(chunk) });
				}
			} catch (error) {
				pushStatus(`Could not attach ${name}: ${error instanceof Error ? error.message : String(error)}`, "warn");
				return;
			}
			if (generation !== attachmentGeneration || !savedPath) return;
			attachments.push({ name, kind, savedPath, bytes: file.size, fingerprint });
			renderAttachmentRow();
			return;
		}
		const bytes = new Uint8Array(await file.arrayBuffer());
		if (generation !== attachmentGeneration) return;
		const actualKind = attachmentKind(name, bytes.subarray(0, 8192));
		const actualCap = maxBytesFor(actualKind);
		if (bytes.length > actualCap) {
			pushStatus(`Skipped ${name} (${formatSize(bytes.length)} exceeds ${formatSize(actualCap)})`, "warn");
			return;
		}
		const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
		if (generation !== attachmentGeneration) return;
		const fingerprint = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
		if (attachments.some((attached) => attached.fingerprint === fingerprint)) return;
		if (actualKind === "text") {
			const content = new TextDecoder().decode(bytes);
			attachments.push({ name, path: name, kind: actualKind, content, bytes: bytes.length, fingerprint });
			renderAttachmentRow();
			return;
		}
		try {
			const data = bytesToBase64(bytes);
			const savedPath = await invoke("save_attachment", { name, data });
			if (generation !== attachmentGeneration) return;
			const previewUrl = actualKind === "image" ? URL.createObjectURL(file) : undefined;
			if (previewUrl) attachmentPreviews.set(savedPath, previewUrl);
			attachments.push({
				name,
				kind: actualKind,
				savedPath,
				previewUrl,
				bytes: bytes.length,
				fingerprint,
				...(actualKind === "image" ? { referenceRole: referenceRole || "REFERENCE" } : {}),
			});
			renderAttachmentRow();
		} catch (error) {
			pushStatus(`Could not attach ${name}: ${error instanceof Error ? error.message : String(error)}`, "warn");
		}
	}

	async function attachImageFromUrl(url) {
		try {
			const resp = await fetch(url);
			if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
			const blob = await resp.blob();
			if (!blob.type.startsWith("image/")) throw new Error("not an image");
			const ext = (blob.type.split("/")[1] || "png").replace("jpeg", "jpg").replace("svg+xml", "svg");
			handleAttachedFiles([new File([blob], `dropped-${Date.now()}.${ext}`, { type: blob.type })]);
		} catch (error) {
			pushStatus(`Could not attach dropped image: ${error instanceof Error ? error.message : String(error)}`, "warn");
		}
	}

	function handleAttachedFiles(fileList, { referenceRole } = {}) {
		const generation = attachmentGeneration;
		for (const file of [...fileList]) {
			attachmentQueue = attachmentQueue.then(() => readAttachedFile(file, generation, referenceRole)).catch((error) => {
				pushStatus(`Could not attach ${file.name}: ${error instanceof Error ? error.message : String(error)}`, "warn");
			});
		}
	}

	function clearAttachments() {
		attachmentGeneration++;
		attachments = [];
		renderAttachmentRow();
	}

	function setupComposerAttachments() {
		attachButton.addEventListener("click", () => togglePlusMenu());
		attachInput.addEventListener("change", () => {
			if (attachInput.files) handleAttachedFiles(attachInput.files);
			attachInput.value = "";
		});
		referenceInput.addEventListener("change", () => {
			if (referenceInput.files) handleAttachedFiles(referenceInput.files, { referenceRole: "MODEL" });
			referenceInput.value = "";
		});
		const dragHasImage = (dt) => {
			const types = [...(dt?.types ?? [])];
			if (types.includes("Files") || types.includes("text/uri-list") || types.includes("text/html")) return true;
			return [...(dt?.items ?? [])].some((it) => it.kind === "file" && it.type.startsWith("image/"));
		};
		form.addEventListener("dragover", (event) => {
			if (!dragHasImage(event.dataTransfer)) return;
			event.preventDefault();
			form.classList.add("drag-over");
		});
		form.addEventListener("dragleave", () => form.classList.remove("drag-over"));
		form.addEventListener("drop", (event) => {
			const dt = event.dataTransfer;
			if (!dt || !dragHasImage(dt)) return;
			event.preventDefault();
			form.classList.remove("drag-over");
			if (dt.files?.length) {
				handleAttachedFiles(dt.files);
				return;
			}
			let imageFile = null;
			for (const it of [...(dt.items ?? [])]) {
				if (it.kind === "file" && it.type.startsWith("image/")) {
					imageFile = it.getAsFile();
					break;
				}
			}
			if (imageFile) {
				handleAttachedFiles([imageFile]);
				return;
			}
			const url = pickDroppedImageUrl(dt.getData("text/uri-list"), dt.getData("text/html"), dt.getData("text/plain"));
			if (url) void attachImageFromUrl(url);
		});
		document.addEventListener("dragover", (event) => {
			if ([...(event.dataTransfer?.types ?? [])].includes("Files")) event.preventDefault();
		});
		document.addEventListener("drop", (event) => {
			if (event.dataTransfer?.files.length) event.preventDefault();
		});
		input.addEventListener("paste", (event) => {
			const files = [...(event.clipboardData?.files ?? [])];
			if (files.length === 0) return;
			if (!event.clipboardData?.getData("text/plain")) event.preventDefault();
			handleAttachedFiles(files);
		});
	}

	// ---- Dictation & Hands-free voice -------------------------------------
	function setupDictation() {
		const micButton = document.querySelector("#mic-button");
		const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
		const languagePicker = document.querySelector("#settings-dictation");
		languagePicker.value = prefs.get("dictationLang", "tr-TR");
		languagePicker.addEventListener("change", () => prefs.set("dictationLang", languagePicker.value));
		if (!micButton || !Recognition) return;
		micButton.hidden = false;
		micButton.addEventListener("click", () => {
			if (voice.active) stopVoice();
			if (dictation) {
				dictation.stop();
				return;
			}
			const draft = input.value.trimEnd();
			const recognition = new Recognition();
			recognition.lang = prefs.get("dictationLang", "tr-TR");
			recognition.continuous = true;
			recognition.interimResults = true;
			recognition.onresult = (event) => {
				const spoken = [...event.results].map((result) => result[0].transcript).join("").trim();
				input.value = draft && spoken ? `${draft} ${spoken}` : draft || spoken;
				resizeInput();
			};
			recognition.onerror = (event) => {
				if (event.error !== "aborted" && event.error !== "no-speech") showToast(`Dictation failed: ${event.error}`);
			};
			recognition.onend = () => {
				if (dictation === recognition) dictation = null;
				micButton.setAttribute("aria-pressed", "false");
				input.focus();
			};
			dictation = recognition;
			micButton.setAttribute("aria-pressed", "true");
			recognition.start();
		});
	}

	function voiceLanguage() {
		return prefs.get("dictationLang", "tr-TR") || navigator.language || "en-US";
	}

	function setVoicePhase(phase) {
		voice.phase = phase;
		const button = document.querySelector("#voice-button");
		if (!button) return;
		button.setAttribute("aria-pressed", String(voice.active));
		button.classList.toggle("listening", phase === "listening");
		button.classList.toggle("speaking", phase === "speaking");
	}

	function stopVoiceListening() {
		clearTimeout(voice.restart);
		const recognition = voice.recognition;
		voice.recognition = null;
		try { recognition?.abort(); } catch {}
		if (voice.phase === "listening") setVoicePhase("thinking");
	}

	function stopVoice() {
		voice.active = false;
		clearTimeout(voice.restart);
		clearTimeout(voice.speakTimer);
		const recognition = voice.recognition;
		voice.recognition = null;
		try { recognition?.abort(); } catch {}
		window.speechSynthesis?.cancel();
		setVoicePhase(null);
	}

	function listenVoice() {
		if (!voice.active) return;
		const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
		if (!Recognition) {
			stopVoice();
			return;
		}
		clearTimeout(voice.restart);
		const draft = input.value.trim();
		let finalText = "";
		let interimShown = false;
		const recognition = new Recognition();
		recognition.lang = voiceLanguage();
		recognition.continuous = false;
		recognition.interimResults = true;
		recognition.onresult = (event) => {
			let interim = "";
			for (let i = event.resultIndex; i < event.results.length; i++) {
				const result = event.results[i];
				if (result.isFinal) finalText += result[0].transcript;
				else interim += result[0].transcript;
			}
			if (interim.trim()) {
				input.value = [draft, interim.trim()].filter(Boolean).join(" ");
				interimShown = true;
				resizeInput();
			}
		};
		recognition.onerror = (event) => {
			if (event.error === "not-allowed" || event.error === "service-not-allowed") {
				showToast("Microphone access is needed for voice conversation.");
				stopVoice();
			}
		};
		recognition.onend = () => {
			if (voice.recognition === recognition) voice.recognition = null;
			if (!voice.active || voice.phase === "thinking" || voice.phase === "speaking") return;
			const spoken = finalText.trim();
			if (spoken) {
				input.value = [draft, spoken].filter(Boolean).join(" ");
				resizeInput();
				setVoicePhase("thinking");
				void runPrompt();
				return;
			}
			if (interimShown) {
				input.value = draft;
				resizeInput();
			}
			voice.restart = setTimeout(listenVoice, 400);
		};
		voice.recognition = recognition;
		setVoicePhase("listening");
		try {
			recognition.start();
		} catch {
			voice.recognition = null;
			voice.restart = setTimeout(listenVoice, 600);
		}
	}

	function speakReply(text) {
		if (!voice.active) return;
		const spoken = speakableText(text);
		const synth = window.speechSynthesis;
		if (!spoken || !synth) {
			listenVoice();
			return;
		}
		synth.cancel();
		const utterance = new SpeechSynthesisUtterance(spoken);
		utterance.lang = voiceLanguage();
		utterance.rate = 1.02;
		const resume = () => {
			clearTimeout(voice.speakTimer);
			if (voice.active) listenVoice();
		};
		utterance.onend = resume;
		utterance.onerror = resume;
		clearTimeout(voice.speakTimer);
		voice.speakTimer = setTimeout(resume, 1500 + spoken.length * 90);
		setVoicePhase("speaking");
		synth.speak(utterance);
	}

	function setupVoice() {
		const button = document.querySelector("#voice-button");
		const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
		if (!button || !Recognition || !window.speechSynthesis) return;
		button.hidden = false;
		button.addEventListener("click", () => {
			if (voice.active) {
				stopVoice();
				return;
			}
			dictation?.abort();
			voice.active = true;
			listenVoice();
		});
	}

	// ---- Identify music (Shazam-style mic capture) ------------------------
	let identifySong = null;
	{
		const musicBtn = document.querySelector("#music-button");
		const card = document.querySelector("#music-card");
		const art = document.querySelector("#music-art");
		const statusEl = document.querySelector("#music-status");
		const titleEl = document.querySelector("#music-title");
		const artistEl = document.querySelector("#music-artist");
		const subEl = document.querySelector("#music-sub");
		const shazamLink = document.querySelector("#music-shazam");
		const appleLink = document.querySelector("#music-apple");
		let listening = false;

		const show = (status, meta = {}) => {
			card.hidden = false;
			statusEl.textContent = status;
			titleEl.textContent = meta.title || "";
			artistEl.textContent = meta.artist || "";
			subEl.textContent = meta.sub || "";
			if (meta.art) art.src = meta.art;
			else art.removeAttribute("src");
			if (meta.shazam) { shazamLink.href = meta.shazam; shazamLink.hidden = false; } else shazamLink.hidden = true;
			if (meta.apple) { appleLink.href = meta.apple; appleLink.hidden = false; } else appleLink.hidden = true;
		};
		const blobToBase64 = (blob) =>
			new Promise((resolve, reject) => {
				const reader = new FileReader();
				reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
				reader.onerror = () => reject(reader.error);
				reader.readAsDataURL(blob);
			});

		async function listenAndIdentify() {
			if (listening) return;
			listening = true;
			musicBtn.classList.add("listening");
			show("Listening…");
			let stream;
			try {
				stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			} catch (error) {
				listening = false;
				musicBtn.classList.remove("listening");
				show(`No microphone: ${error?.message || error}`);
				return;
			}
			const mime = pickAudioMime();
			const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
			const chunks = [];
			recorder.ondataavailable = (event) => {
				if (event.data.size) chunks.push(event.data);
			};
			recorder.onstop = async () => {
				for (const track of stream.getTracks()) track.stop();
				musicBtn.classList.remove("listening");
				show("Identifying…");
				const ext = mime.includes("mp4") || mime.includes("aac") ? "mp4" : "webm";
				try {
					const audioB64 = await blobToBase64(new Blob(chunks, { type: mime || "audio/webm" }));
					const res = await invoke("identify_music", { audioB64, ext });
					if (res?.ok) {
						show("", {
							title: res.title || "Unknown title",
							artist: res.artist || "",
							sub: [res.album, res.released].filter(Boolean).join(" · "),
							art: res.art || "",
							shazam: res.url || "",
							apple: res.applemusic || "",
						});
					} else {
						show(`No match${res?.error ? ` (${res.error})` : ""} — play it louder / closer and try again.`);
					}
				} catch (error) {
					show(`Could not identify: ${typeof error === "string" ? error : error?.message || error}`);
				} finally {
					listening = false;
				}
			};
			recorder.start();
			setTimeout(() => {
				if (recorder.state !== "inactive") recorder.stop();
			}, 9000);
		}

		musicBtn?.addEventListener("click", listenAndIdentify);
		identifySong = listenAndIdentify;
		document.querySelector("#music-card-close")?.addEventListener("click", () => {
			card.hidden = true;
		});
	}

	return {
		fillUserMessage,
		renderAttachmentRow,
		handleAttachedFiles,
		clearAttachments,
		getAttachmentsCount: () => attachments.length,
		awaitAttachmentQueue: () => attachmentQueue,
		buildComposerPrompt: () => buildPrompt(input.value.trim(), attachments),
		setupComposerAttachments,
		setupDictation,
		abortDictation: () => dictation?.abort(),
		setupVoice,
		isVoiceActive: () => voice.active,
		getVoicePhase: () => voice.phase,
		stopVoiceListening,
		stopVoice,
		listenVoice,
		speakReply,
		identifySong: () => identifySong?.(),
	};
}
