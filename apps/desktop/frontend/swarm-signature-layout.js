/** Pure Signature SVG geometry. Positions encode agent identity, not fake activity.
 * Cards form a visible Controller -> Agents -> Verification architecture.
 */
export const SIGNATURE_GRAPH_WIDTH = 1000;
export function signatureGraphLayout(agents) {
  const count = agents.length;
  const columns = count <= 4 ? 2 : 3;
  const rows = Math.max(1, Math.ceil(count / columns));
  const cardWidth = columns === 2 ? 400 : 278;
  const cardHeight = 90;
  const firstY = 263;
  const rowStep = 142;
  const agentsY = firstY + (rows - 1) * rowStep;
  const centers = columns === 2 ? [280, 720] : [176, 500, 824];
  const nodes = agents.map((agent, index) => {
    const row = Math.floor(index / columns);
    const col = index % columns;
    const countInRow = Math.min(columns, count - row * columns);
    // Keep an incomplete final row symmetric around the controller's axis.
    const x = countInRow === 1 ? 500
      : countInRow === 2 && columns === 3 ? [335, 665][col]
      : centers[col];
    return { id:agent.id, x, y:firstY + row * rowStep, width:cardWidth, height:cardHeight };
  });
  const gateY = agentsY + 117;
  return {
    width:SIGNATURE_GRAPH_WIDTH,
    height:gateY + 142,
    controller:{x:350,y:42,width:300,height:94},
    gate:{x:300,y:gateY,width:400,height:88},
    nodes,
  };
}
