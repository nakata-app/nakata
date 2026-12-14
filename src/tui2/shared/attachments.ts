/** Keep attachment state and the numbered placeholders in the prompt as one
 * state machine. Images and videos have independent numbering. */
export function syncAttachmentsToPrompt<I, V>(
	value: string,
	images: readonly I[],
	videos: readonly V[],
): { value: string; images: I[]; videos: V[] } {
	const presentImages = new Set<number>();
	const presentVideos = new Set<number>();
	for (const match of value.matchAll(/\[(Image|Video) #(\d+)\]/g)) {
		const index = Number(match[2]);
		if (match[1] === "Image") presentImages.add(index);
		else presentVideos.add(index);
	}

	const imageNumbers = new Map<number, number>();
	const nextImages: I[] = [];
	for (let i = 0; i < images.length; i++) {
		const oldNumber = i + 1;
		if (!presentImages.has(oldNumber)) continue;
		nextImages.push(images[i]!);
		imageNumbers.set(oldNumber, nextImages.length);
	}

	const videoNumbers = new Map<number, number>();
	const nextVideos: V[] = [];
	for (let i = 0; i < videos.length; i++) {
		const oldNumber = i + 1;
		if (!presentVideos.has(oldNumber)) continue;
		nextVideos.push(videos[i]!);
		videoNumbers.set(oldNumber, nextVideos.length);
	}

	const nextValue = value.replace(
		/\[(Image|Video) #(\d+)\]/g,
		(full, kind: "Image" | "Video", raw: string) => {
			const next = (kind === "Image" ? imageNumbers : videoNumbers).get(
				Number(raw),
			);
			return next === undefined ? full : `[${kind} #${next}]`;
		},
	);

	return { value: nextValue, images: nextImages, videos: nextVideos };
}
