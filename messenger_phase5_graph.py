"""LangGraph orchestrator: Phase 5 (OpenCode via HTTP) for Messenger -> OpenCode.

Runs ON Thinh's Fedora machine, inside the repo. Dispatches coding steps to
OpenCode (opencode/big-pickle), verifies after each step (test/build), and
routes failures back to OpenCode with the error output. Stops on unrecoverable
failure. State is checkpointed to .phase5-graph-state.json so a rerun resumes.
"""
import json
import os
import subprocess
import sys
import time
from typing import TypedDict

from langgraph.graph import StateGraph, START, END

REPO = os.path.expanduser("~/Documents/Messenger to Opencode")
STATE_FILE = os.path.join(REPO, ".phase5-graph-state.json")
LOG_FILE = os.path.join(REPO, ".phase5-graph.log")
PLAN = ".plan-phase5.md"
OPENCODE = os.path.expanduser("~/.opencode/bin/opencode")
STEP_TIMEOUT = 1500  # seconds per opencode step


def log(msg: str) -> None:
    line = f"[{time.strftime('%H:%M:%S')}] {msg}"
    print(line, flush=True)
    with open(LOG_FILE, "a") as f:
        f.write(line + "\n")


def run(cmd: list[str], timeout: int = 300) -> tuple[int, str]:
    p = subprocess.run(cmd, cwd=REPO, capture_output=True, text=True, timeout=timeout)
    return p.returncode, (p.stdout + p.stderr)


def opencode(prompt: str) -> tuple[int, str]:
    return run([OPENCODE, "run", "--model", "opencode/big-pickle", prompt],
               timeout=STEP_TIMEOUT)


STEPS = [
    {
        "id": "task1-client",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 1 (create src/opencode.ts, the OpenCode HTTP client), exactly "
            "as specified in the plan, with the exact commit message(s) given "
            "there, in order. Run the listed test(s) and make sure they pass "
            "before committing. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npm", "run", "build"],
        "commits": 1,
    },
    {
        "id": "task2-client-tests",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 2 (create src/opencode.test.ts with the scripted fake serve), exactly "
            "as specified in the plan, with the exact commit message(s) given "
            "there, in order. Run the listed test(s) and make sure they pass "
            "before committing. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npx", "tsx", "src/opencode.test.ts"],
        "commits": 1,
    },
    {
        "id": "task3-store",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 3 (store.completeWithReply + store tests), exactly "
            "as specified in the plan, with the exact commit message(s) given "
            "there, in order. Run the listed test(s) and make sure they pass "
            "before committing. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npx", "tsx", "src/store.test.ts"],
        "commits": 2,
    },
    {
        "id": "task4-wire",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 4 (wire client into worker.ts and server.ts, incl. startup reachability probe), exactly "
            "as specified in the plan, with the exact commit message(s) given "
            "there, in order. Run the listed test(s) and make sure they pass "
            "before committing. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npm", "test"],
        "commits": 1,
    },
    {
        "id": "task5-worker-tests",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 5 (worker tests against the fake serve), exactly "
            "as specified in the plan, with the exact commit message(s) given "
            "there, in order. Run the listed test(s) and make sure they pass "
            "before committing. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npx", "tsx", "src/worker.test.ts"],
        "commits": 1,
    },
    {
        "id": "task6-testcmd",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 6 (wire npm test to the opencode suite), exactly "
            "as specified in the plan, with the exact commit message(s) given "
            "there, in order. Run the listed test(s) and make sure they pass "
            "before committing. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npm", "test"],
        "commits": 1,
    },
    {
        "id": "task7-checkpoint",
        "prompt": (
            f"Read {PLAN} in this repo and implement ONLY Task 7 (create scripts/fake-opencode.ts and scripts/opencode-check.ts; run opencode-check twice plus replay-check, queue-check, restart-check once each, all passing, before committing), exactly "
            "as specified in the plan, with the exact commit message(s) given "
            "there, in order. Run the listed test(s) and make sure they pass "
            "before committing. No explanatory comments beyond what is "
            "strictly necessary. Do not touch any other task."
        ),
        "verify": ["npx", "tsx", "scripts/opencode-check.ts"],
        "commits": 1,
    },
]


class GraphState(TypedDict):
    step_index: int
    done: list[str]
    failed: str


def load_state() -> GraphState:
    if os.path.exists(STATE_FILE):
        with open(STATE_FILE) as f:
            return json.load(f)
    return {"step_index": 0, "done": [], "failed": ""}


def save_state(s: GraphState) -> None:
    with open(STATE_FILE, "w") as f:
        json.dump(s, f)


def head_count() -> int:
    code, out = run(["git", "rev-list", "--count", "HEAD"])
    return int(out.strip()) if code == 0 else -1


def do_step(state: GraphState) -> GraphState:
    idx = state["step_index"]
    if idx >= len(STEPS):
        return state
    step = STEPS[idx]
    if step["id"] in state["done"]:
        state["step_index"] = idx + 1
        return state
    log(f"STEP {step['id']}: dispatching to OpenCode")
    before = head_count()
    code, out = opencode(step["prompt"])
    if code != 0:
        log(f"STEP {step['id']}: opencode exited {code}: {out[-800:]}")
    vcode, vout = run(step["verify"], timeout=600)
    if vcode != 0:
        log(f"STEP {step['id']}: verify FAILED, sending error back to OpenCode")
        fix_prompt = (
            f"Read {PLAN}. The step '{step['id']}' was implemented but its "
            f"verification command ({' '.join(step['verify'])}) fails with:\n"
            f"{vout[-3000:]}\nFix the implementation so the verification "
            "passes, then commit the fix with a message starting with "
            f"'fix: '. Keep changes minimal and within this step's scope."
        )
        opencode(fix_prompt)
        vcode, vout = run(step["verify"], timeout=600)
        if vcode != 0:
            state["failed"] = step["id"]
            save_state(state)
            log(f"STEP {step['id']}: STILL FAILING after fix attempt: {vout[-800:]}")
            return state
    after = head_count()
    made = after - before if before >= 0 and after >= 0 else -1
    log(f"STEP {step['id']}: verify OK, commits made this step: {made} "
        f"(expected ~{step['commits']})")
    state["done"].append(step["id"])
    state["step_index"] = idx + 1
    save_state(state)
    return state


def route(state: GraphState) -> str:
    if state.get("failed"):
        return END
    if state["step_index"] >= len(STEPS):
        return END
    return "step"


def main() -> int:
    os.chdir(REPO)
    state = load_state()
    log(f"graph start: state={state}")
    g = StateGraph(GraphState)
    g.add_node("step", do_step)
    g.add_edge(START, "step")
    g.add_conditional_edges("step", route, {"step": "step", END: END})
    app = g.compile()
    final = app.invoke(state, {"recursion_limit": 50})
    if final.get("failed"):
        log(f"GRAPH FAILED at step {final['failed']}")
        return 1
    log(f"GRAPH DONE: {final['done']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
