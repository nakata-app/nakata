import { expect,test } from "bun:test";
import { organizationLearningSummary, planOrganization, type OrganizationOutcome } from "./organization-policy.ts";

test("simple work stays small",()=>{
 const p=planOrganization({taskCount:1,writeTaskCount:1,uncertainty:.1,risk:.2});
 expect(p.topology).toBe("direct"); expect(p.maxParticipants).toBe(1);
});

test("history selects the strongest alternative, not the first above the default", () => {
 const prior: OrganizationOutcome[] = [];
 for (const topology of ["parallel-discovery", "challenge-repair", "research-synthesis"] as const) {
  for (let i = 0; i < 10; i++) {
   const success = topology === "challenge-repair" || (topology === "parallel-discovery" && i < 3);
   prior.push({ topology, taskClass: "x", success, cost: 1, recognition: success, verification: success });
  }
 }
 expect(planOrganization({taskCount:5,writeTaskCount:0,uncertainty:.4,risk:.2,taskClass:"x",prior}).topology).toBe("challenge-repair");
});
test("risky uncertain work learns challenge-repair",()=>{
 const p=planOrganization({taskCount:3,writeTaskCount:1,uncertainty:.8,risk:.8});
 expect(p.topology).toBe("challenge-repair"); expect(p.phases).toContain("challenge");
});
test("verified organization history can override a weak default",()=>{
 const prior:OrganizationOutcome[]=[
  {topology:"challenge-repair",taskClass:"x",success:true,cost:1,recognition:true,verification:true},
  {topology:"challenge-repair",taskClass:"x",success:true,cost:1,recognition:true,verification:true},
  {topology:"parallel-discovery",taskClass:"x",success:false,cost:1,recognition:false,verification:false},
  {topology:"parallel-discovery",taskClass:"x",success:false,cost:1,recognition:false,verification:false},
 ];
 expect(planOrganization({taskCount:2,writeTaskCount:0,uncertainty:.4,risk:.2,prior}).topology).toBe("challenge-repair");
});
test("organization metrics separate recognition from verified success",()=>{
 const s=organizationLearningSummary([{topology:"direct",taskClass:"x",success:true,cost:10,recognition:false,verification:true}]);
 expect(s.direct.verifiedSuccessRate).toBe(1); expect(s.direct.recognitionRate).toBe(0);
});


test("verified history learns a smaller participation cap without overriding hard safety limits",()=>{
 const prior:OrganizationOutcome[]=[
  {topology:"parallel-discovery",taskClass:"read:large:normal",success:true,cost:40,participants:3,taskCount:12,recognition:true,verification:true},
  {topology:"parallel-discovery",taskClass:"read:large:normal",success:true,cost:45,participants:3,taskCount:12,recognition:true,verification:true},
 ];
 const plan=planOrganization({taskCount:12,writeTaskCount:1,uncertainty:.4,risk:.3,taskClass:"read:large:normal",prior});
 expect(plan.topology).toBe("parallel-discovery");
 expect(plan.maxParticipants).toBe(3);
 expect(plan.reason).toContain("participation cap learned");
});
