"""Harbor (Terminal-Bench 2.x) installed-agent adapter for the nakata CLI.

Usage:
  PYTHONPATH=bench/terminal-bench harbor run -d terminal-bench/terminal-bench-2-1 \
    -a nakata_tb_agent:NakataAgent -m ollama/deepseek-v4.1-flash \
    --ae OLLAMA_API_KEY=... -k 1 -n 2

The agent binary is a Linux x64 single-file build of bin/nakata.ts
(bun --compile inside an amd64 oven/bun container); task images are amd64-only, see
README. Path: $NAKATA_TB_BINARY, default ~/.nakata/bin/nakata-linux-x64.
Model slug is passed through unchanged (nakata resolves provider/model itself);
provider credentials reach the container only via --agent-env / environment.
"""
from __future__ import annotations

import json
import os
import re
import shlex
import urllib.error
import urllib.request
from pathlib import Path

from harbor.agents.agent_auth_resolution import ModelConnectionSpec
from harbor.agents.installed.base import BaseInstalledAgent, InstalledAgentOptions, with_prompt_template
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

REMOTE_BIN = "/usr/local/bin/nakata"
LOG_DIR = "/logs/agent"
# Same tool surface the evolution-lab evaluator gives the candidate: core file
# and shell tools only, no sub-agents / web / skills (keeps runs comparable).
# BashOutput/KillBash stay allowed: Bash auto-detaches monitoring waits and
# long Docker operations, so without them a detached command (apt install,
# make) can never be polled again. Verified 2026-12-12: adaptive-rejection-sampler
# timed out at 1800s while "sleep 60; cat /tmp/rinstall.exit" sat detached and
# the agent logged "can't use BashOutput (disallowed)".
ALLOWED_TOOLS = "Read,Grep,Glob,LS,Edit,Write,MultiEdit,Bash,BashOutput,KillBash,TodoWrite"
DISALLOWED_TOOLS = (
    "Agent,SwarmStart,Workflow,Zeus,Nest,Fleet,SlashCommand,SkillManage,EnableMcp,"
    "WebSearch,WebFetch,ToolSearch,Skill"
)
# Non-interactive, no warmup, no verification sub-agent: mirrors agentEvaluationEnv().
# Container 127.0.0.1 is the container itself; host-side proxies (e.g. the
# refuseless gateway on 8799) are reached through the VM's host gateway.
HOST_GATEWAY = os.environ.get("NAKATA_TB_HOST_GATEWAY", "192.168.5.2")

# Second pass when the first one changed nothing on disk: the usual failure is
# "explained the design, never wrote it" (circuit-fibsqrt, 2026-12-12).
WRITE_RETRY_PROMPT = (
    "You did not change any file that already existed in the working directory, so the task is "
    "unsolved. Do the actual work now: write the deliverable with absolute paths (if you wrote a "
    "generator, run it so the real output file lands), then run the task's own check and fix what "
    "it reports. Do not just describe the solution."
)

AGENT_ENV = {
    "SVELKA_NO_WARMUP": "1",
    "SVELKA_EVOLUTION": "off",
    "SVELKA_VERIFICATION_AGENT": "0",
    "NAKATA_MAX_TIME": "900",
    # Each container has a new machine id; keep bench tasks out of install counts.
    "SVELKA_NO_INSTALL_REPORT": "1",
    # Rosetta (VZ amd64 emulation) hangs JavaScriptCore's JIT in an unbounded
    # spin; interpreter mode runs fine and is the only way the linux-x64 binary
    # executes under harbor on Apple Silicon (verified 2026-12-11).
    "BUN_JSC_useJIT": "0",
}


class NakataOptions(InstalledAgentOptions):
    max_turns: int = 80
    max_time: int = 900
    # The task runs in an isolated, ephemeral container, so nakata runs fully
    # unrestricted here -- parity with OpenCode's --dangerously-skip-permissions.
    # dontAsk denied arbitrary Bash (python heredocs), so nakata wrote untested
    # code and failed tasks it could otherwise solve (e.g. cancel-async-tasks).
    permission_mode: str = "bypassPermissions"


class NakataAgent(BaseInstalledAgent):
    # nakata resolves provider/model itself from the slug; no harbor-side auth.
    MODEL_CONNECTION = ModelConnectionSpec()
    options_model = NakataOptions

    @staticmethod
    def name() -> str:
        return "nakata"

    def get_version_command(self) -> str | None:
        return f"{REMOTE_BIN} --version"

    def parse_version(self, stdout: str) -> str:
        return stdout.strip().splitlines()[0] if stdout.strip() else "unknown"

    def _binary(self) -> Path:
        path = Path(os.environ.get("NAKATA_TB_BINARY", "~/.nakata/bin/nakata-linux-x64")).expanduser()
        if not path.is_file():
            raise FileNotFoundError(f"nakata Linux binary not found at {path}; build it per bench/terminal-bench/README.md first")
        return path

    async def install(self, environment: BaseEnvironment) -> None:
        await environment.upload_file(self._binary(), "/tmp/nakata-upload")
        await self.exec_as_root(
            environment,
            command=f"install -m 0755 /tmp/nakata-upload {REMOTE_BIN} && rm -f /tmp/nakata-upload && mkdir -p {LOG_DIR} && {REMOTE_BIN} --version",
            # exec_as_root defaults to env=None; without BUN_JSC_useJIT=0 the
            # Rosetta-spin hang hits the setup version probe (AgentSetupTimeout,
            # verified 2026-12-11: 2 full jobs, 5/5 + 2/5 trials timed out).
            env=AGENT_ENV,
        )

    async def _detect_version(self, environment: BaseEnvironment) -> str | None:
        # BaseInstalledAgent._detect_version calls environment.exec(command=...)
        # without env; under Rosetta that probe spins the JSC JIT hang and the
        # whole setup times out (exception.txt: _detect_version -> exec, job
        # 2026-12-11__20-28-28, 5/5 AgentSetupTimeout). Same fix as install().
        result = await environment.exec(command=f"{REMOTE_BIN} --version", env=AGENT_ENV)
        if result.return_code != 0 or not result.stdout:
            return None
        return result.stdout.strip()

    @with_prompt_template
    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        if not self.model_name:
            raise ValueError("pass -m provider/model, e.g. -m ollama/deepseek-v4.1-flash")
        opts: NakataOptions = self.options  # type: ignore[assignment]
        env = {
            **AGENT_ENV,
            **(self.model_connection.env or {}),
            "NAKATA_MAX_TIME": str(opts.max_time),
            # Sansürsüz modeller headless'ta 18+ onayı olmadan tek satır yazıp
            # stop_reason=safety ile çıkıyor (2026-12-12 circuit-fibsqrt: hiç
            # dosya yazmadı, exit 0). Konteynerde ayar dosyası yok, env yeter.
            "NAKATA_ADULT_CONSENT": "1",
        }
        for key in (
            "OLLAMA_API_KEY",
            "OPENROUTER_API_KEY",
            "NANO_API_KEY",
            "KIE_API_KEY",
            "EVREN_API_KEY",
            "EVREN_BASE_URL",
            "REFUSELESS_API_KEY",
            "REFUSELESS_BASE_URL",
        ):
            value = os.environ.get(key)
            if value:
                env[key] = value
        # A host-side proxy on 127.0.0.1 is the container itself, so rewrite
        # loopback base URLs to the VM gateway that routes back to the host.
        for key, value in env.items():
            if key.endswith("_BASE_URL"):
                env[key] = re.sub(r"//(?:127\.0\.0\.1|localhost)(?=[:/])", f"//{HOST_GATEWAY}", value)
        # Preflight (single place, right after env prep): one 1-token chat probe
        # against the resolved provider so a dead credential or an empty balance
        # kills the job BEFORE a container is burned on it (2026-12-12 circuit:
        # agent killed mid-run by 402 Balance too low). Local providers skip it.
        self._preflight_probe(env)
        command = (
            # Pre-seeding the first-run marker also stops the install ping in
            # binaries built before SVELKA_NO_INSTALL_REPORT existed.
            f"mkdir -p \"$HOME/.svelka\" && : > \"$HOME/.svelka/install-reported\"; "
            f"cd /app 2>/dev/null || cd \"$HOME\"; "
            # Marker is stamped right before the run, so the write check below
            # only sees files the agent touched (2026-12-12: circuit-fibsqrt ran,
            # reported success and left /app/gates.txt exactly as shipped).
            f"find . -type f 2>/dev/null | grep -v -e '^./\\.git/' > {LOG_DIR}/files.before; "
            f"touch {LOG_DIR}/write.marker; "
            f"{self._invocation(opts, instruction)}; "
            f"echo $? > {LOG_DIR}/nakata.exit; "
            f"find . -newer {LOG_DIR}/write.marker -type f 2>/dev/null | grep -v -e '^./\\.git/' > {LOG_DIR}/files.after; "
            f"changed=$(wc -l < {LOG_DIR}/files.after); echo \"$changed\" > {LOG_DIR}/write-check; "
            f"touched=$(grep -Fxf {LOG_DIR}/files.before {LOG_DIR}/files.after | wc -l); "
            f"echo \"$touched\" > {LOG_DIR}/write-existing; "
            f'if [ "$touched" -eq 0 ]; then '
            f"{self._invocation(opts, WRITE_RETRY_PROMPT)}; "
            f"echo $? > {LOG_DIR}/nakata.retry.exit; "
            f"fi"
        )
        await self.exec_as_agent(environment, command=command, env=env, timeout_sec=int(opts.max_time) + 120)

    @staticmethod
    def _preflight_probe(env: dict[str, str]) -> None:
        """Fail fast when the provider is unreachable/unfunded (peer-requested 2026-12-13).

        Logs "preflight: <reason>" and raises before the agent run starts, so harbor
        marks the trial failed without burning setup time. Skipped when no api key is
        present (local providers like ollama have no HTTP bill).
        """
        api_key = env.get("REFUSELESS_API_KEY") or env.get("NANO_API_KEY") or env.get("OPENROUTER_API_KEY")
        base_url = (env.get("REFUSELESS_BASE_URL") or "https://api.refuseless.com/v1").rstrip("/")
        if not api_key:
            return
        body = json.dumps({
            "model": "glm-5.3-flash-abliterated",
            "max_tokens": 1,
            "messages": [{"role": "user", "content": "ok"}],
        }).encode()
        req = urllib.request.Request(
            f"{base_url}/chat/completions",
            data=body,
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                print(f"preflight: ok ({resp.status} {base_url})")
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode(errors="replace")[:200]
            reason = {401: "401 auth", 402: "402 balance", 403: "403 auth"}.get(exc.code, f"{exc.code} http")
            print(f"preflight: {reason} — aborting before agent run ({detail})")
            raise
        except (urllib.error.URLError, TimeoutError) as exc:
            print(f"preflight: unreachable {base_url} — aborting before agent run ({exc})")
            raise

    def _invocation(self, opts: "NakataOptions", prompt: str) -> str:
        return (
            f"{REMOTE_BIN} --lean --output-format json --model {shlex.quote(self.model_name)} "
            f"--max-turns {int(opts.max_turns)} --max-time {int(opts.max_time)} "
            f"--permission-mode {shlex.quote(opts.permission_mode)} "
            f"--allowedTools {ALLOWED_TOOLS} --disallowedTools {DISALLOWED_TOOLS} "
            f"-p {shlex.quote(prompt)} "
            f">> {LOG_DIR}/nakata.json 2>> {LOG_DIR}/nakata.stderr"
        )

    def populate_context_post_run(self, context: AgentContext) -> None:
        """Read nakata's JSON result (synced to logs_dir) for token usage, when present."""
        # --output-format json prints one JSON object per line; the final
        # {"type":"result",...,"usage":{input,output}} line is the last one.
        data = None
        try:
            for line in reversed((self.logs_dir / "nakata.json").read_text().splitlines()):
                line = line.strip()
                if not line.startswith("{"):
                    continue
                obj = json.loads(line)
                if isinstance(obj, dict) and obj.get("type") == "result":
                    data = obj
                    break
        except Exception:
            return
        if data is None:
            return
        usage = data.get("usage") if isinstance(data, dict) else None
        if isinstance(usage, dict):
            context.n_input_tokens = usage.get("input") or usage.get("input_tokens")
            context.n_output_tokens = usage.get("output") or usage.get("output_tokens")
            cost = usage.get("cost_usd") or usage.get("cost")
            if isinstance(cost, (int, float)):
                context.cost_usd = float(cost)
