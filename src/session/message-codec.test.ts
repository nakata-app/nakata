import { expect, test } from "bun:test";
import type { ToolCall } from "../types/core.ts";
import { isRecord, parseOptionalImages, parseOptionalMetadata, parseOptionalToolCalls } from "./message-codec.ts";

test("optional message fields reject malformed JSON without side effects", () => {
 for (const raw of [null,"","{broken","null","42","true"]) {
  expect(parseOptionalMetadata(raw)).toBeUndefined();
  expect(parseOptionalImages(raw)).toBeUndefined();
  expect(parseOptionalToolCalls(raw)).toBeUndefined();
 }
 expect(isRecord([])).toBe(false); expect(isRecord(null)).toBe(false);
 expect(parseOptionalMetadata(JSON.stringify({note:"saved"}))).toEqual({note:"saved"});
});

test("tool call decoder preserves usable records and runtime provenance", () => {
 const valid: ToolCall={id:"call-1",name:"Read",input:{path:"src/x.ts"},thoughtSignature:"signature",runtimeModel:"fixture",runtimeProvider:"custom"};
 const raw=JSON.stringify([null,{},valid,{...valid,input:[]},{...valid,id:""},{...valid,thoughtSignature:42}]);
 expect(parseOptionalToolCalls(raw)).toEqual([valid]);
 expect(parseOptionalToolCalls("[]")).toBeUndefined();
});

test("image decoder preserves supported structural values and omits broken rows", () => {
 const valid={mediaType:"image/png",data:"fixture-base64"};
 expect(parseOptionalImages(JSON.stringify([valid,null,{}, {...valid,data:""}, {...valid,mediaType:5}]))).toEqual([valid]);
 expect(parseOptionalImages("[]")).toBeUndefined();
});
