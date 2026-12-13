import { adaptiveTextContainsSecret } from "./adaptive-sanitization.ts";

const ABSOLUTE_OR_FRAGMENT_PATH = /(?:^|[\s(])(?:\/(?:[^\s/()]+\/?)*|(?:[\w.-]+\/)+[\w.-]+|(?:[\w.-]+\\)+[\w.-]+|[A-Za-z]:\\[^\s()]+|\\\\[^\s\\()]+\\[^\s()]+|~[\\/][^\s()]+|\$(?:HOME|USERPROFILE|XDG_CONFIG_HOME)[\\/][^\s()]+|\$\{(?:HOME|USERPROFILE|XDG_CONFIG_HOME)\}[\\/][^\s()]+|%(?:USERPROFILE|APPDATA|LOCALAPPDATA)%\\[^\s()]+)/u;
const RAW_CODE = /`|=>|(?:^|\s)(?:async\s+function|function|class|const|let|var|import|export|def|fn)\s+[\w$]+\s*(?:[=({:]|from\b)|\breturn\s+[^\s]/;
const URL = /\b[A-Z][A-Z0-9+.-]*:\/\//i;
const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u;

export function preferenceTextIsSafe(value: string): boolean {
  const text = value.trim().replace(/\s+/g, " ");
  return !(
    CONTROL_CHARS.test(value)
    || adaptiveTextContainsSecret(value)
    || ABSOLUTE_OR_FRAGMENT_PATH.test(text)
    || RAW_CODE.test(value)
    || URL.test(text)
    || EMAIL.test(text)
  );
}
