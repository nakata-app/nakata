import { expect, test } from "bun:test";
import { INITIAL_STATE, parseMultipleKeypresses } from "./parse-keypress.ts";
import { mapKey } from "../tui2/keymap.ts";

test("coalesced interrupt and EOF keys retain each action", () => {
 const [keys] = parseMultipleKeypresses(INITIAL_STATE, Buffer.from("\x03\x03\x04"));
 expect(keys.filter(k => k.kind === "key").map(k => mapKey(k, { busy: false, overlay: false, empty: true }).type))
  .toEqual(["ctrl-c", "ctrl-c", "quit"]);
});
test("mixed input preserves printable runs around interrupt bytes", () => {
 const [keys] = parseMultipleKeypresses(INITIAL_STATE, "a\x03b\x04");
 expect(keys.map(k => k.sequence)).toEqual(["a", "\x03", "b", "\x04"]);
});
test("bracketed pasted interrupts never execute as key actions", () => {
 const [keys] = parseMultipleKeypresses(INITIAL_STATE, "\x1b[200~a\x03\x03\x04\x1b[201~");
 expect(keys).toHaveLength(1);
 const key=keys[0]!;
 expect(key.kind).toBe("key");
 if(key.kind!=="key")throw Error("expected paste key");
 expect(mapKey(key,{busy:false,overlay:false,empty:true})).toEqual({type:"paste",text:"a\x03\x03\x04"});
});
