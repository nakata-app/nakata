const XML_ESCAPE = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const xml = (value) => String(value).replace(/[&<>"]/g, (char) => XML_ESCAPE[char]);

const SYMBOLS = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε",
  zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ",
  lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", varpi: "ϖ", rho: "ρ",
  sigma: "σ", varsigma: "ς", tau: "τ", upsilon: "υ", phi: "φ", varphi: "ϕ",
  chi: "χ", psi: "ψ", omega: "ω", Gamma: "Γ", Delta: "Δ", Theta: "Θ",
  Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  infty: "∞", partial: "∂", nabla: "∇", sum: "∑", prod: "∏", int: "∫",
  oint: "∮", times: "×", cdot: "·", div: "÷", pm: "±", mp: "∓",
  le: "≤", leq: "≤", ge: "≥", geq: "≥", neq: "≠", approx: "≈",
  equiv: "≡", sim: "∼", to: "→", rightarrow: "→", leftarrow: "←",
  Rightarrow: "⇒", Leftarrow: "⇐", iff: "⟺", in: "∈", notin: "∉",
  subset: "⊂", subseteq: "⊆", cup: "∪", cap: "∩", land: "∧", lor: "∨",
  forall: "∀", exists: "∃", neg: "¬", emptyset: "∅", ldots: "…", cdots: "⋯",
  vert: "|", Vert: "‖", angle: "∠", degree: "°",
};

const OPERATORS = new Set(["+", "-", "−", "=", "<", ">", "(", ")", "[", "]", ",", ";", ":", "|", "/", "!", "′", "°"]);

function readArgument(state) {
  while (state.index < state.source.length && /\s/.test(state.source[state.index])) state.index++;
  if (state.source[state.index] === "{") {
    state.index++;
    return "<mrow>" + readSequence(state, true) + "</mrow>";
  }
  return readAtom(state);
}

function readTextArgument(state) {
  while (state.index < state.source.length && /\s/.test(state.source[state.index])) state.index++;
  if (state.source[state.index] !== "{") return "";
  state.index++;
  const start = state.index;
  let depth = 1;
  while (state.index < state.source.length && depth) {
    const c = state.source[state.index++];
    if (c === "{") depth++;
    else if (c === "}") depth--;
  }
  return state.source.slice(start, Math.max(start, state.index - 1));
}

function readCommand(state) {
  state.index++;
  if (state.index >= state.source.length) return "<mo>\\</mo>";
  if (!/[A-Za-z]/.test(state.source[state.index])) {
    const char = state.source[state.index++];
    const map = { ",": '<mspace width="0.167em"/>', ";": '<mspace width="0.278em"/>', ":": '<mspace width="0.222em"/>', "!": '<mspace width="-0.167em"/>', " ": '<mspace width="0.333em"/>', "%": "<mo>%</mo>", "$": "<mo>$</mo>", "{": "<mo>{</mo>", "}": "<mo>}</mo>" };
    return map[char] || "<mo>" + xml(char) + "</mo>";
  }
  const start = state.index;
  while (state.index < state.source.length && /[A-Za-z]/.test(state.source[state.index])) state.index++;
  const command = state.source.slice(start, state.index);

  if (command === "frac" || command === "dfrac" || command === "tfrac") {
    return "<mfrac>" + readArgument(state) + readArgument(state) + "</mfrac>";
  }
  if (command === "sqrt") {
    while (/\s/.test(state.source[state.index] || "")) state.index++;
    let index = "";
    if (state.source[state.index] === "[") {
      state.index++;
      const begin = state.index;
      while (state.index < state.source.length && state.source[state.index] !== "]") state.index++;
      index = state.source.slice(begin, state.index);
      if (state.source[state.index] === "]") state.index++;
    }
    const radicand = readArgument(state);
    return index ? "<mroot>" + radicand + "<mn>" + xml(index) + "</mn></mroot>" : "<msqrt>" + radicand + "</msqrt>";
  }
  if (["text", "textrm", "textnormal"].includes(command)) {
    return "<mtext>" + xml(readTextArgument(state)).replace(/\s+/g, " ") + "</mtext>";
  }
  if (["mathrm", "mathbf", "mathit", "mathsf", "mathtt"].includes(command)) {
    const variant = { mathrm: "normal", mathbf: "bold", mathit: "italic", mathsf: "sans-serif", mathtt: "monospace" }[command];
    return '<mstyle mathvariant="' + variant + '">' + readArgument(state) + "</mstyle>";
  }
  if (["sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan", "log", "ln", "exp", "lim", "max", "min", "sup", "inf", "det", "Pr"].includes(command)) {
    return '<mi mathvariant="normal">' + xml(command) + "</mi>";
  }
  if (command === "quad") return '<mspace width="1em"/>';
  if (command === "qquad") return '<mspace width="2em"/>';
  if (command === "left" || command === "right" || command === "displaystyle" || command === "limits" || command === "nolimits") return "";
  if (Object.hasOwn(SYMBOLS, command)) {
    const symbol = SYMBOLS[command];
    return /^(?:sum|prod|int|oint)$/.test(command) ? "<mo>" + symbol + "</mo>" : "<mi>" + symbol + "</mi>";
  }
  return "<mi>" + xml("\\" + command) + "</mi>";
}

function readAtom(state) {
  const source = state.source;
  const c = source[state.index];
  if (c === undefined) return "";
  if (c === "{") {
    state.index++;
    return "<mrow>" + readSequence(state, true) + "</mrow>";
  }
  if (c === "\\") return readCommand(state);
  if (c === "}") return "";
  if (/[0-9]/.test(c)) {
    const start = state.index++;
    while (state.index < source.length && /[0-9.]/.test(source[state.index])) state.index++;
    return "<mn>" + xml(source.slice(start, state.index)) + "</mn>";
  }
  if (/[A-Za-z]/.test(c)) {
    state.index++;
    return "<mi>" + xml(c) + "</mi>";
  }
  state.index++;
  if (c === " ") return '<mspace width="0.25em"/>';
  return (OPERATORS.has(c) || /[=+*]/.test(c))
    ? "<mo>" + xml(c) + "</mo>"
    : "<mo>" + xml(c) + "</mo>";
}

function readSequence(state, stopAtBrace = false) {
  const items = [];
  while (state.index < state.source.length) {
    if (state.source[state.index] === "}") {
      if (stopAtBrace) state.index++;
      break;
    }
    if (state.source[state.index] === "^" || state.source[state.index] === "_") {
      items.push("<mo>" + xml(state.source[state.index++]) + "</mo>");
      continue;
    }
    let base = readAtom(state);
    if (!base) { state.index++; continue; }
    let sub = null;
    let sup = null;
    while (state.index < state.source.length && (state.source[state.index] === "_" || state.source[state.index] === "^")) {
      const marker = state.source[state.index++];
      const value = readArgument(state);
      if (marker === "_") sub = value;
      else sup = value;
    }
    if (sub !== null && sup !== null) base = "<msubsup>" + base + sub + sup + "</msubsup>";
    else if (sub !== null) base = "<msub>" + base + sub + "</msub>";
    else if (sup !== null) base = "<msup>" + base + sup + "</msup>";
    items.push(base);
  }
  return items.length > 1 ? "<mrow>" + items.join("") + "</mrow>" : (items[0] || "");
}

export function latexToMathML(source, display = false) {
  const input = String(source ?? "").trim().slice(0, 2000);
  if (!input) return "";
  const state = { source: input, index: 0 };
  const body = readSequence(state);
  return '<math xmlns="http://www.w3.org/1998/Math/MathML"' + (display ? ' display="block"' : "") + ">" + body + "</math>";
}
