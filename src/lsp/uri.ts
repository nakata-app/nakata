// file:// URI <-> absolute path helpers. LSP identifies documents by URI; the
// rest of Svelka works in absolute filesystem paths. Node's URL handles the
// percent-encoding and (on Windows) the drive-letter/forward-slash details, so
// we delegate to it rather than hand-roll escaping.

import { pathToFileURL, fileURLToPath } from "node:url";

/** Convert an absolute filesystem path to a file:// URI. */
export function pathToUri(absPath: string): string {
	return pathToFileURL(absPath).href;
}

/** Convert a file:// URI back to an absolute filesystem path. */
export function uriToPath(uri: string): string {
	return fileURLToPath(uri);
}
