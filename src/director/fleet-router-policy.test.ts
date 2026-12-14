import { expect, test } from "bun:test";
import type { FleetTask as PublicFleetTask } from "./fleet.ts";
import { fallbackFleetTasks, parseFleetRouterTasks, type FleetTask } from "./fleet-router-policy.ts";

test("router owns its task contract while public Fleet types stay compatible", () => {
 const task:PublicFleetTask={type:"reader",task:"Inspect module"};
 const routed:FleetTask=task;
 expect(parseFleetRouterTasks(JSON.stringify([routed]),1)).toEqual([task]);
});

test("router parser keeps mutation profiles out and respects output bounds", () => {
 const raw=JSON.stringify([{type:"editor",task:"mutate"},{type:"reader",task:" read "},{type:"scout",task:"search"}]);
 expect(parseFleetRouterTasks(raw,1)).toEqual([{type:"reader",task:"read"}]);
 expect(parseFleetRouterTasks("not JSON",2)).toBeNull();
 expect(fallbackFleetTasks("goal","parse-error").map(t=>t.type)).toEqual(["scout","searcher"]);
});
