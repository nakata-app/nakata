export type WhatsAppEventListener = (...args: unknown[]) => unknown;

export interface WhatsAppEventSource {
	on(name: string, listener: WhatsAppEventListener): unknown;
	off(name: string, listener: WhatsAppEventListener): unknown;
}

export function subscribeWhatsAppEvents(
	events: WhatsAppEventSource,
	onCredentials: WhatsAppEventListener,
	onConnection: WhatsAppEventListener,
): () => void {
	let active = true;
	const credentialsListener: WhatsAppEventListener = (...args) => {
		if (active) return onCredentials(...args);
	};
	const connectionListener: WhatsAppEventListener = (...args) => {
		if (active) return onConnection(...args);
	};

	events.on("creds.update", credentialsListener);
	events.on("connection.update", connectionListener);

	return () => {
		if (!active) return;
		active = false;
		events.off("creds.update", credentialsListener);
		events.off("connection.update", connectionListener);
	};
}
