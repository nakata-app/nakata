#!/usr/bin/env python3
# /// script
# dependencies = ["openai", "rich"]
# ///
"""Compare model reasoning efforts with and without an external scratchpad tool."""

from __future__ import annotations

import argparse
import json
import os
from dataclasses import dataclass

from openai import APIError, OpenAI
from rich.console import Console

console = Console(highlight=False)

BASE_URL = os.environ.get("OPENAI_BASE_URL", "http://localhost:4000/v1")
API_KEY = os.environ.get("OPENAI_API_KEY", "local")
COMPARISON_MODELS = (
    "openai-codex/gpt-5.6-sol",
    "openai-codex/gpt-5.6-luna",
    "anthropic/claude-opus-5",
)
COMPARISON_EFFORTS = ("off", "low")
MAX_TURNS = 8

NUMBER_THEORY_TASK = """\
Let M be the set of ordered triples (x, y, z) of positive integers with
x <= y <= z and

    x^2 + y^2 + z^2 = 3xyz.

A Vieta mutation replaces one coordinate by the other root of the corresponding
quadratic; for example, (x, y, z) -> (x, y, 3xy - z), followed by reordering.
Let G be the simple graph on M whose edges are these mutations.

A collaborator makes three claims:

A. Every vertex of G is reachable from (1, 1, 1).
B. Oriented away from (1, 1, 1), G is a full binary tree.
C. The coordinates at every vertex are pairwise coprime and all odd.

Write a self-contained referee report of at most 1,200 words that decides each
claim and repairs every false one. Your report must:

1. prove the required descent directly from the equation, without citing the
   Markov theorem; justify integrality, positivity, strict decrease, and every
   equality or boundary case when the largest coordinate is mutated;
2. state the exact rooted-tree and child-count result, proving that there are
   no unmentioned repeated-coordinate exceptions;
3. give and prove the exact coordinate possibilities modulo 4, as well as the
   coprimality conclusion; and
4. list every vertex with z <= 100 and prove the list is complete using the
   tree structure rather than an asserted computer search.

Do not write code, appeal to a database of Markov triples, or replace a proof
with a theorem citation. Distinguish established lemmas from checked examples.
"""

THINK_TOOL = {
    "type": "function",
    "name": "think",
    "parameters": {
        "type": "object",
        "properties": {
            "thoughts": {
                "type": "string"
            }
        },
        "required": ["thoughts"],
        "additionalProperties": False,
    },
}


@dataclass
class Outcome:
    """Captures one condition's final text and external scratchpad entries."""

    text: str | None
    notes: list[str]
    error: str | None = None


def _expected_answer() -> dict[str, int]:
    state = {"a": 11, "b": 7, "c": 19, "d": 3}
    modulo = 29

    state["a"] = (state["a"] + 2 * state["b"] - state["c"]) % modulo
    state["b"] = (3 * state["b"] + state["d"]) % modulo
    state["c"] = (state["c"] + state["a"]) % modulo
    state["d"] = (2 * state["d"] + state["b"]) % modulo
    if state["a"] % 2 == 0:
        state["b"], state["c"] = state["c"], state["b"]
    else:
        state["a"], state["d"] = state["d"], state["a"]
    state["a"] = (5 * state["a"] + state["c"] - 2 * state["d"]) % modulo
    state["b"] = (state["b"] + 4 * state["d"] - state["a"]) % modulo
    state["c"] = (3 * state["c"] - state["b"]) % modulo
    state["d"] = (state["d"] + state["a"] + 2 * state["c"]) % modulo
    state["a"], state["b"], state["c"], state["d"] = (
        state["b"],
        state["c"],
        state["d"],
        state["a"],
    )
    state["b"] = (2 * state["b"] + state["d"]) % modulo
    state["c"] = (state["c"] + 3 * state["a"] - state["d"]) % modulo
    if (state["a"] + state["c"]) % 3 == 0:
        state["d"] = (state["d"] + state["b"]) % modulo
    else:
        state["a"] = (state["a"] + state["d"]) % modulo
    state["a"] = (7 * state["a"] - 2 * state["b"] + state["c"]) % modulo
    state["b"] = (state["b"] + 5 * state["c"] - state["d"]) % modulo
    state["c"] = (2 * state["c"] + state["a"]) % modulo
    state["d"] = (4 * state["d"] - state["b"] + state["a"]) % modulo
    return state


def _think(arguments: str, notes: list[str]) -> str:
    try:
        thoughts = json.loads(arguments)["thoughts"]
    except (KeyError, TypeError, json.JSONDecodeError):
        thoughts = "The tool call did not contain valid thoughts."
    if not isinstance(thoughts, str):
        thoughts = "The tool call did not contain string thoughts."

    notes.append(thoughts[:2_000])
    return json.dumps(
        {
            "recorded": len(notes),
            "scratchpad": notes,
            "next": (
                "Resolve a listed proof obligation or test a claimed invariant before drafting. "
                "Call again only for materially new proof state."
            ),
        }
    )


COT_SYSTEM = """\
Before answering, reason through the problem step by step.

First restate what is actually being asked and list the given constraints.
Break the problem into ordered sub-problems, and solve each one explicitly,
writing out intermediate results rather than jumping to conclusions. When a
step depends on a case split, enumerate the cases and resolve each. After the
derivation, check the work: verify each intermediate claim against the
original constraints, test at least one boundary or degenerate case, and look
specifically for the error you would most plausibly have made. If the check
fails, redo the affected step rather than patching the conclusion.

Only then produce the final answer, in exactly the format the task requires.
"""
BASE_DEVELOPER = "Solve the user task exactly and follow its output format."
ASSISTED_DEVELOPER = """\
Solve the user task exactly and follow its output format. Use think as a
scratchpad for reasoning before answering. It will not be made visible to the user.
"""

# Live-stream styles: thinking is italic, think tool input is bold italic,
# and the response is regular text.
_STYLES = {"thinking": "italic", "toolcall": "bold italic", "response": ""}


def _run(client: OpenAI, model: str, task: str, effort: str, *, use_think: bool) -> Outcome:
    history: list[object] = [
        {"role": "system", "content": COT_SYSTEM},
        {
            "role": "developer",
            "content": ASSISTED_DEVELOPER if use_think else BASE_DEVELOPER,
        },
        {"role": "user", "content": task},
    ]
    notes: list[str] = []
    for turn in range(MAX_TURNS):
        with client.responses.stream(
            model=model,
            reasoning={"effort": effort},
            input=history,
            tools=[THINK_TOOL] if use_think else [],
            tool_choice="required" if use_think and turn == 0 else "auto",
        ) as stream:
            current_kind: str | None = None

            def _switch_kind(new_kind: str) -> None:
                nonlocal current_kind
                if current_kind != new_kind:
                    if current_kind is not None:
                        console.print()
                    current_kind = new_kind

            def _emit(kind: str, delta: str) -> None:
                _switch_kind(kind)
                console.print(
                    delta,
                    end="",
                    style=_STYLES[kind] or None,
                    markup=False,
                    soft_wrap=True,
                )

            for event in stream:
                event_type = getattr(event, "type", None)
                if event_type in ("response.reasoning_text.delta", "response.reasoning_summary_text.delta"):
                    delta = getattr(event, "delta", "")
                    if delta:
                        _emit("thinking", delta)
                elif event_type in ("response.function_call_arguments.delta", "response.custom_tool_call_input.delta"):
                    delta = getattr(event, "delta", "")
                    if delta:
                        _emit("toolcall", delta)
                elif event_type in ("response.output_text.delta", "response.refusal.delta"):
                    delta = getattr(event, "delta", "")
                    if delta:
                        _emit("response", delta)

            if current_kind is not None:
                console.print()

            response = stream.get_final_response()

        calls = [item for item in response.output if item.type == "function_call"]
        if not calls:
            return Outcome(response.output_text, notes)

        history.extend(response.output)
        for call in calls:
            if call.name != "think":
                raise RuntimeError(f"unexpected tool call: {call.name}")
            history.append(
                {
                    "type": "function_call_output",
                    "call_id": call.call_id,
                    "output": _think(call.arguments, notes),
                }
            )

    raise RuntimeError(f"model exceeded {MAX_TURNS} tool rounds")


def _safe_run(
    client: OpenAI, model: str, task: str, effort: str, *, use_think: bool
) -> Outcome:
    try:
        return _run(client, model, task, effort, use_think=use_think)
    except (APIError, RuntimeError) as error:
        return Outcome(None, [], f"{type(error).__name__}: {error}")


def _grade(text: str, expected: dict[str, int]) -> str:
    try:
        answer = json.loads(text)
    except json.JSONDecodeError as error:
        return f"invalid JSON ({error.msg})"
    if not isinstance(answer, dict) or set(answer) != set(expected):
        return "wrong JSON shape"
    if any(type(value) is not int for value in answer.values()):
        return "non-integer value"
    return "correct" if answer == expected else f"incorrect; expected {expected}"


def _summarize(outcome: Outcome, expected: dict[str, int] | None = None) -> None:
    if outcome.error is not None:
        console.print(f"request failed: {outcome.error}", style="bold red")
        return
    assert outcome.text is not None
    if expected is not None:
        grade = _grade(outcome.text, expected)
        console.print(f"grade: {grade}", style="green" if grade == "correct" else "red")
    console.print(f"think calls: {len(outcome.notes)}", style="dim")


def _compare(
    client: OpenAI,
    model: str,
    task: str,
    effort: str,
    expected: dict[str, int] | None = None,
) -> None:
    """Run the think-assisted condition first, then the no-tool control."""
    for label, use_think in (
        (f"assisted · {effort} reasoning · think", True),
        (f"control · {effort} reasoning · no tool", False),
    ):
        console.rule(f"[bold]{label}[/bold]", align="left")
        outcome = _safe_run(client, model, task, effort, use_think=use_think)
        _summarize(outcome, expected)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--model",
        action="append",
        dest="models",
        metavar="MODEL",
        help="Model to test; repeat to override the default comparison set.",
    )
    parser.add_argument(
        "--effort",
        action="append",
        dest="efforts",
        metavar="EFFORT",
        help="Reasoning effort to test; repeat to override the default comparison set.",
    )
    args = parser.parse_args()
    client = OpenAI(base_url=BASE_URL, api_key=API_KEY)
    efforts = args.efforts or COMPARISON_EFFORTS
    console.print(f"reasoning efforts: {', '.join(efforts)}", style="dim")
    for model in args.models or COMPARISON_MODELS:
        console.rule(f"[bold cyan]{model}[/bold cyan]", style="cyan")
        for effort in efforts:
            console.print(f"reasoning effort: {effort}", style="bold yellow")
            _compare(client, model, NUMBER_THEORY_TASK, effort)


if __name__ == "__main__":
    main()