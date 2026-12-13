/** Human identity for the account footer. Status text is never an avatar. */
export function accountIdentity(info = {}, customName = "") {
	const candidate = [customName, info?.displayName, info?.name, info?.username, info?.email?.split("@")[0]]
		.find((v) => typeof v === "string" && v.trim().length > 0);
	const displayName = candidate?.trim().slice(0, 80) || "";
	return {
		label: displayName || "Signed in",
		initial: displayName ? [...displayName][0].toLocaleUpperCase("tr") : "👤",
	};
}
